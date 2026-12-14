import {
  readFileOverlaps,
  readWorkingFiles,
  type BoardItem,
  type FileOverlap,
  type WorkingFile,
  type WorkingFiles,
} from "@keel/shared";
import type { BlackboardService } from "./blackboard.ts";
import type { KernelEventBus } from "./event-bus.ts";
import type { WorktreeService } from "./worktree.ts";

/** How often a running card's working copy is checked for changed files. */
export const FILE_CHECK_INTERVAL_MS = 5_000;

const SECRETARY = "tianqing-secretary";
const NOTE_FILE_LIMIT = 5;

interface Watch {
  itemId: string;
  runId: string;
  timer: ReturnType<typeof setInterval>;
  pending: Promise<void> | null;
  /** Set once the card was merged or its copy removed: nothing more is written for this run. */
  dropped: boolean;
}

function sameFiles(left: WorkingFile[], right: WorkingFile[]): boolean {
  return left.length === right.length &&
    left.every((file, index) => file.path === right[index]!.path && file.change === right[index]!.change);
}

function sameOverlaps(left: FileOverlap[], right: FileOverlap[]): boolean {
  const key = (list: FileOverlap[]) =>
    JSON.stringify([...list].sort((a, b) => a.itemId.localeCompare(b.itemId)).map((o) => [o.itemId, o.title, o.files]));
  return key(left) === key(right);
}

export function overlapNote(otherTitle: string, files: string[]): string {
  const shown = files.slice(0, NOTE_FILE_LIMIT).join("、");
  const more = files.length > NOTE_FILE_LIMIT ? ` 等 ${files.length} 个文件` : "";
  return `和「${otherTitle}」都改了 ${shown}${more}，合并时可能冲突。`;
}

/**
 * Keeps track of which files each card's working copy changed while a member runs on it,
 * and warns when two open cards change the same file.
 */
export class FileRadar {
  private readonly watches = new Map<string, Watch>();
  private readonly unsubscribers: Array<() => void> = [];
  private disposed = false;
  private readonly board: BlackboardService;
  private readonly worktree: WorktreeService;
  private readonly intervalMs: number;

  constructor(board: BlackboardService, bus: KernelEventBus, worktree: WorktreeService, intervalMs = FILE_CHECK_INTERVAL_MS) {
    this.board = board;
    this.worktree = worktree;
    this.intervalMs = intervalMs;
    const forget = (event: { refId: string | null; payload: Record<string, unknown> }) => {
      const itemId = typeof event.payload.itemId === "string" ? event.payload.itemId : event.refId;
      if (itemId) this.forget(itemId);
    };
    this.unsubscribers.push(
      bus.subscribe("worktree.merged", forget),
      bus.subscribe("worktree.removed", forget),
      bus.subscribe("item.amended", (event) => {
        const changes = event.payload.changes as Record<string, unknown> | undefined;
        if (changes && "status" in changes) this.safely(() => this.updateOverlaps());
      }),
    );
  }

  /**
   * Start checking the card's working copy. The returned function stops the checks and
   * records the final list once.
   */
  watch(itemId: string, runId: string): () => Promise<void> {
    if (this.disposed) return async () => {};
    const watch: Watch = {
      itemId,
      runId,
      pending: null,
      dropped: false,
      timer: setInterval(() => {
        if (!watch.pending) watch.pending = this.refresh(watch, true).finally(() => (watch.pending = null));
      }, this.intervalMs),
    };
    watch.timer.unref?.();
    this.watches.set(runId, watch);
    return async () => {
      clearInterval(watch.timer);
      this.watches.delete(runId);
      await watch.pending;
      await this.refresh(watch, false);
    };
  }

  /** Check the card's working copy now (the timer does this every few seconds). */
  async refreshNow(runId: string): Promise<void> {
    const watch = this.watches.get(runId);
    if (!watch) return;
    await watch.pending;
    await this.refresh(watch, true);
  }

  /** After a restart no run is going any more: mark lists left live by the previous kernel as stopped. */
  recoverAfterRestart(): void {
    for (const item of this.board.listItems()) {
      const current = readWorkingFiles(item);
      if (current?.live) this.writeFiles(item.id, { ...current, live: false, updatedAt: new Date().toISOString() });
    }
  }

  dispose(): void {
    this.disposed = true;
    for (const watch of this.watches.values()) {
      clearInterval(watch.timer);
      watch.dropped = true;
    }
    this.watches.clear();
    for (const unsub of this.unsubscribers) unsub();
    this.unsubscribers.length = 0;
  }

  private async refresh(watch: Watch, live: boolean): Promise<void> {
    if (this.disposed || watch.dropped) return;
    let files: WorkingFile[] | null;
    try {
      files = await this.worktree.changedFiles(watch.itemId);
    } catch {
      files = null;
    }
    // A copy that cannot be read right now (just removed, git busy) is skipped until the next check.
    if (!files || this.disposed || watch.dropped) return;
    this.safely(() => {
      const item = this.board.getItem(watch.itemId);
      if (!item) return;
      const previous = readWorkingFiles(item);
      if (!previous && files.length === 0) return;
      const filesChanged = !previous || !sameFiles(previous.files, files);
      if (!filesChanged && previous.live === live && previous.runId === watch.runId) return;
      this.writeFiles(item.id, { files, live, runId: watch.runId, updatedAt: new Date().toISOString() });
      if (filesChanged) this.updateOverlaps();
    });
  }

  private writeFiles(itemId: string, workingFiles: WorkingFiles): void {
    this.board.amendItem({ itemId, actor: SECRETARY, reason: "files:changed", payloadPatch: { workingFiles } });
  }

  /** The card was merged or its working copy removed: its changes no longer count. */
  private forget(itemId: string): void {
    for (const watch of this.watches.values()) {
      if (watch.itemId === itemId) watch.dropped = true;
    }
    this.safely(() => {
      const item = this.board.getItem(itemId);
      if (!item || (!readWorkingFiles(item) && readFileOverlaps(item).length === 0)) return;
      this.board.amendItem({
        itemId, actor: SECRETARY, reason: "files:cleared", payloadPatch: { workingFiles: null, fileOverlaps: [] },
      });
      this.updateOverlaps();
    });
  }

  /** Compare every open card's changed files and keep `fileOverlaps` on each card current. */
  private updateOverlaps(): void {
    if (this.disposed) return;
    const items = this.board.listItems();
    const open = items
      .filter((item) => item.status === "active")
      .map((item) => ({ item, paths: new Set((readWorkingFiles(item)?.files ?? []).map((file) => file.path)) }))
      .filter((entry) => entry.paths.size > 0);
    const next = new Map<string, FileOverlap[]>();
    for (const a of open) {
      const overlaps: FileOverlap[] = [];
      for (const b of open) {
        if (a === b) continue;
        const shared = [...a.paths].filter((file) => b.paths.has(file)).sort();
        if (shared.length) overlaps.push({ itemId: b.item.id, title: b.item.title, files: shared });
      }
      next.set(a.item.id, overlaps);
    }

    const newPairs: Array<[BoardItem, BoardItem, string[]]> = [];
    for (const item of items) {
      const before = readFileOverlaps(item);
      const after = next.get(item.id) ?? [];
      if (before.length === 0 && after.length === 0) continue;
      for (const overlap of after) {
        if (item.id < overlap.itemId && !before.some((old) => old.itemId === overlap.itemId)) {
          const other = items.find((candidate) => candidate.id === overlap.itemId);
          if (other) newPairs.push([item, other, overlap.files]);
        }
      }
      if (!sameOverlaps(before, after)) {
        this.board.amendItem({ itemId: item.id, actor: SECRETARY, reason: "files:overlap", payloadPatch: { fileOverlaps: after } });
      }
    }
    for (const [a, b, files] of newPairs) {
      this.board.flagHighlight(a.id, SECRETARY, overlapNote(b.title, files));
      this.board.flagHighlight(b.id, SECRETARY, overlapNote(a.title, files));
    }
  }

  /** File tracking only informs; a failure here must never interrupt a run or a merge. */
  private safely(work: () => void): void {
    if (this.disposed) return;
    try {
      work();
    } catch {
      // Skipped; the next check tries again.
    }
  }
}
