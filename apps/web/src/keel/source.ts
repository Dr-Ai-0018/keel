import { t } from "../lib/i18n";
import { keelParentCycles, readItemLinks, readKeelPayload, type BoardItem, type DivergencePayload, type KeelNodeChange, type KeelNodeMeta, type KeelPayload, type LedgerEvent, type OwnerState } from "@keel/shared";
import { awaitingReview } from "../lib/loop-types";
import type { AgentRun } from "../store/society";
import { rollUp, type KeelLane, type KeelNode, type KeelState, type KeelTree } from "./model";

/** A board and its optional authoritative structure, kept together through live updates and replay. */
export type KeelBoard = Map<string, BoardItem> & { keelNodes?: ReadonlyMap<string, KeelNodeMeta> | null };

function nodeChange(event: LedgerEvent): KeelNodeChange | undefined {
  if (event.kind !== "keel.node.set" && event.kind !== "keel.node.removed") return;
  return event.payload as KeelNodeChange;
}

function updateNode(nodes: Map<string, KeelNodeMeta>, id: string, node: KeelNodeMeta | null): void {
  if (node) nodes.set(id, node);
  else nodes.delete(id);
}

export function applyKeelEvents(nodes: ReadonlyMap<string, KeelNodeMeta>, events: LedgerEvent[]): ReadonlyMap<string, KeelNodeMeta> {
  let next: Map<string, KeelNodeMeta> | undefined;
  for (const event of events) {
    const change = nodeChange(event);
    if (!change) continue;
    next ??= new Map(nodes);
    updateNode(next, change.itemId, change.after);
  }
  return next ?? nodes;
}

/**
 * Reads the `payload.keel` convention from `@keel/shared`.
 * Cards without it hang under one "current" milestone, so today's board still draws honestly.
 * A card whose hint is malformed is treated as if it had none: it lands on "current" too.
 */
function hints(item: BoardItem): KeelPayload {
  const read = readKeelPayload(item);
  if (read.invalid.length === 0) return read.keel;
  // The kernel draft files member subtasks with keel.kind "subtask", which the shared reader
  // does not know. It is a task under its parent, so keep the rest of the hint.
  const raw = item.payload.keel as Record<string, unknown> | undefined;
  if (read.invalid.length === 1 && read.invalid[0] === "kind" && raw?.kind === "subtask") return read.keel;
  return {};
}

export function stateOf(item: BoardItem, running: Record<string, AgentRun>): KeelState {
  if (item.status === "archived") return "abandoned";
  if (item.status === "resolved") return "done";
  if (awaitingReview(item)) return "review";
  if (item.owner) return running[item.owner]?.sliceId === item.id ? "running" : "claimed";
  return "todo";
}

/** The stage that collects cards with no (usable) place on the keel. */
export const CURRENT_ID = "keel:current";

/**
 * Keep only parent links that point at a card on the keel and do not loop back.
 * Every card in a cycle loses its link (and so lands on "current"); cards hanging off
 * a cycle keep theirs and follow it there.
 */
function resolveParents(wanted: Map<string, string | undefined>, nodes: Map<string, KeelNode>): Map<string, string> {
  const parentOf = new Map<string, string>();
  for (const [id, parentId] of wanted) if (parentId && nodes.has(parentId)) parentOf.set(id, parentId);
  for (const id of keelParentCycles(parentOf)) parentOf.delete(id);
  return parentOf;
}

export function deriveFromBoard(items: KeelBoard, running: Record<string, AgentRun>): KeelTree {
  const all = [...items.values()];
  const intent = all.find((i) => i.zone === "intent" && i.status === "active");
  const structure = items.keelNodes;

  // Experiment tasks are known from the divergence that spawned them.
  const experimentOf = new Map<string, BoardItem>();
  for (const item of all) {
    if (item.zone !== "divergences") continue;
    const taskId = (item.payload as DivergencePayload).resolution?.experimentTaskId;
    if (taskId) experimentOf.set(taskId, item);
  }

  const placement = new Map<string, KeelPayload>();
  const cards = all.filter((item) => {
    if (item.status === "superseded") return false;
    const node = structure?.get(item.id);
    const h: KeelPayload = structure
      ? { kind: node?.spineKind, parent: node?.parentId ?? undefined, order: node?.order ?? undefined, lane: node?.lane, tag: node?.tag ?? undefined }
      : hints(item);
    const legacyExperiment = !structure && experimentOf.has(item.id);
    const visible = item.zone === "tasks" || h.kind === "milestone" || legacyExperiment || h.lane === "experiment";
    if (!visible || (item.status === "archived" && !legacyExperiment && !h.lane)) return false;
    placement.set(item.id, h);
    return true;
  });
  const nodes = new Map<string, KeelNode>();
  const order = new Map<string, number>();
  for (const item of cards) {
    const h = placement.get(item.id)!;
    const lane: KeelLane = h.lane ?? (!structure && experimentOf.has(item.id) ? "experiment" : "main");
    const sourceId = item.payload.sourceDivergenceId;
    const divergence = experimentOf.get(item.id) ?? (typeof sourceId === "string" ? items.get(sourceId) : undefined);
    nodes.set(item.id, {
      id: item.id,
      kind: h.kind === "milestone" ? "milestone" : "task",
      title: item.title,
      tag: h.tag,
      state: stateOf(item, running),
      lane,
      owner: item.owner ?? undefined,
      itemId: item.id,
      caption:
        lane === "experiment"
          ? t("source.fromDecisionAbandonWithoutMerging", { value1: divergence?.title ?? "" })
          : lane === "side"
            ? t("source.branchMergeIntoMainWhenComplete")
            : undefined,
      children: [],
      branches: [],
    });
    order.set(item.id, h.order ?? Date.parse(item.createdAt));
  }

  // Where each card wants to hang. An experiment without its own parent grows where its
  // divergence was raised: the divergence's keel parent, else the first card it derives from.
  const wanted = new Map<string, string | undefined>();
  for (const item of cards) {
    let parentId = placement.get(item.id)?.parent;
    const divergence = experimentOf.get(item.id);
    if (!structure && !parentId && divergence) {
      parentId = hints(divergence).parent ?? readItemLinks(divergence).derivedFrom?.find((id) => nodes.has(id) && id !== item.id);
    }
    wanted.set(item.id, parentId);
  }
  const parentOf = resolveParents(wanted, nodes);

  const current: KeelNode = { id: CURRENT_ID, kind: "milestone", title: t("source.currentTasks"), state: "todo", lane: "main", children: [], branches: [] };
  const milestones: KeelNode[] = [];
  const byOrder = (a: KeelNode, b: KeelNode) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0);

  for (const item of cards.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0))) {
    const node = nodes.get(item.id)!;
    const parentId = parentOf.get(item.id);
    const parent = parentId ? nodes.get(parentId) : undefined;
    // A milestone that asked for no parent is a rib; one whose parent is broken falls back to "current".
    if (node.kind === "milestone" && !parent && !wanted.get(item.id)) {
      milestones.push(node);
      continue;
    }
    const host = parent ?? current;
    if (node.lane !== "main") host.branches.push(node);
    else host.children.push(node);
  }
  for (const node of nodes.values()) {
    node.children.sort(byOrder);
    node.branches.sort(byOrder);
    // A task with sub-steps renders them as twigs.
    for (const child of node.children) if (node.kind !== "milestone") child.kind = "step";
  }

  const ribs = [...milestones];
  if (current.children.length > 0 || current.branches.length > 0 || ribs.length === 0) ribs.push(current);

  const root: KeelNode = {
    id: "keel:root",
    kind: "root",
    title: intent?.title ?? t("source.noProjectGoalYet"),
    itemId: intent?.id,
    state: "todo",
    lane: "main",
    children: ribs,
    branches: [],
  };
  return { root: rollUp(root), goal: { title: t("labels.goal"), caption: structure?.size ? t("source.taskList") : t("source.noRoadmapStructureYet") }, sample: false };
}

/* ───────── Replay: the board as it stood after event #seq ───────── */

export interface Snapshot {
  items: KeelBoard;
  running: Record<string, AgentRun>;
}

/**
 * Rebuild who held what at `seq` by folding the ledger over today's cards.
 * Titles and payloads come from the current board; existence, ownership, supersession
 * and runs come from the events, which is all the keel needs.
 */
export function snapshotAt(items: KeelBoard, history: LedgerEvent[], seq: number): Snapshot {
  const createdAt = new Map<string, number>();
  const structure = items.keelNodes ? new Map(items.keelNodes) : null;
  const seenNodes = new Set<string>();
  for (const event of history) {
    if ((event.kind === "item.created" || event.kind === "intent.set" || event.kind === "divergence.opened" || event.kind === "proposal.submitted") && event.refId && !createdAt.has(event.refId)) {
      createdAt.set(event.refId, event.seq);
    }
    const change = nodeChange(event);
    if (!structure || !change) continue;
    if (!seenNodes.has(change.itemId)) {
      updateNode(structure, change.itemId, change.migrated ? change.after : change.before);
      seenNodes.add(change.itemId);
    }
    if (event.seq <= seq) updateNode(structure, change.itemId, change.after);
  }
  const state = new Map<string, { owner: string | null; ownerState: OwnerState; superseded: boolean; resolution: boolean; resolved: boolean }>();
  const running: Record<string, AgentRun> = {};
  for (const event of history) {
    if (event.seq > seq) break;
    const id = event.refId;
    const cur = id ? (state.get(id) ?? { owner: null, ownerState: "idle" as OwnerState, superseded: false, resolution: false, resolved: false }) : null;
    // Core-loop events (not in @keel/shared's kind union yet).
    switch (event.kind as string) {
      case "item.submitted":
        if (id && cur) state.set(id, event.payload.skipReview === true ? { ...cur, owner: null, ownerState: "done", resolved: true } : { ...cur, ownerState: "reviewing" });
        break;
      case "item.reviewed":
        if (id && cur) state.set(id, event.payload.verdict === "approve" ? { ...cur, owner: null, ownerState: "done", resolved: true } : { ...cur, ownerState: "editing" });
        break;
      case "item.amended": {
        const changes = event.payload.changes as { status?: string } | undefined;
        if (id && cur && changes?.status) state.set(id, { ...cur, resolved: changes.status === "resolved" });
        break;
      }
      case "run.cancelled": {
        // Filed by whoever cancelled; the member is in payload.agentId.
        const agent = typeof event.payload.agentId === "string" ? event.payload.agentId : event.actor;
        if (running[agent]?.runId === event.payload.runId) delete running[agent];
        break;
      }
    }
    switch (event.kind) {
      case "owner.claimed":
        if (id && cur) state.set(id, { ...cur, owner: String(event.payload.owner ?? event.actor), ownerState: (event.payload.state as OwnerState) ?? "editing" });
        break;
      case "owner.released":
        if (id && cur) state.set(id, { ...cur, owner: null, ownerState: (event.payload.nextState as OwnerState) ?? "done" });
        break;
      case "item.superseded":
        if (id && cur) state.set(id, { ...cur, superseded: true });
        break;
      case "divergence.resolved":
      case "sovereign.decided":
        if (id && cur) state.set(id, { ...cur, resolution: true });
        break;
      case "run.started":
        running[event.actor] = { runId: String(event.payload.runId ?? ""), sliceId: ((event.payload.itemId ?? event.payload.sliceId) as string | null) ?? null, startedAt: event.at };
        break;
      case "run.finished":
        if (running[event.actor]?.runId === event.payload.runId) delete running[event.actor];
        break;
    }
  }

  const past = new Map<string, BoardItem>();
  for (const item of items.values()) {
    const born = createdAt.get(item.id);
    if (born !== undefined && born > seq) continue;
    const s = state.get(item.id);
    const payload = item.payload as DivergencePayload;
    past.set(item.id, {
      ...item,
      owner: s?.owner ?? null,
      ownerState: s?.ownerState ?? "idle",
      status: s?.superseded
        ? "superseded"
        : item.zone === "divergences"
          ? s?.resolution
            ? item.status
            : "active"
          : item.status === "archived"
            ? item.status
            : s?.resolved
              ? "resolved"
              : "active",
      payload: item.zone === "divergences" && !s?.resolution && payload.resolution ? { ...payload, resolution: undefined } : item.payload,
    });
  }
  return { items: Object.assign(past, { keelNodes: structure }), running };
}
