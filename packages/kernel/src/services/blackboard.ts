import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { keelPayloadFromNode } from "@keel/shared";
import type {
  ArtifactKind,
  BoardItem,
  BoardZone,
  DivergenceOption,
  DivergencePayload,
  ItemStatus,
  KeelNodeChange,
  KeelNodeMeta,
  LedgerEvent,
  LedgerEventKind,
  OwnerState,
  ReviewVerdict,
  TaskEscalation,
  TaskHistoryEntry,
  PendingEscalation,
} from "@keel/shared";
import { KernelError } from "../infrastructure/errors.ts";
import type { KernelEventBus } from "./event-bus.ts";
import { KeelNodes, legacyKeelNodes } from "./keel-nodes.ts";

const VALID_OWNER_STATES = new Set<OwnerState>(["idle", "editing", "waiting", "reviewing", "done"]);
const VALID_ARTIFACT_KINDS = new Set<ArtifactKind>(["diff", "doc", "test", "note"]);

export function submissionRef(item: BoardItem) {
  const submission = item.payload.lastSubmission as { version?: number; commitSha?: string } | undefined;
  return { version: submission?.version ?? 0, commitSha: submission?.commitSha ?? null };
}

function normalizeArtifactPath(rawPath: string): string {
  return rawPath.trim().replace(/\\/g, "/").replace(/^\.\//, "");
}

function inferArtifactKind(filePath: string): ArtifactKind {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".diff") || lower.endsWith(".patch")) {
    return "diff";
  }
  if (/(^|[\\/._-])(test|spec)([\\/._-]|$)/.test(lower)) {
    return "test";
  }
  return "doc";
}

function assertValidOwnerState(state: string, fieldName: string): asserts state is OwnerState {
  if (!VALID_OWNER_STATES.has(state as OwnerState)) {
    throw new KernelError(`Invalid ${fieldName}: ${state}`, 400);
  }
}

export interface CreateItemInput {
  zone: BoardZone;
  kind: string;
  title: string;
  summary: string;
  author: string;
  filePath?: string | null;
  payload?: Record<string, unknown>;
  /** Internal callers can set structure directly; HTTP create still accepts payload.keel. */
  keel?: unknown;
}

export interface AmendItemInput {
  itemId: string;
  actor: string;
  title?: string;
  summary?: string;
  status?: ItemStatus;
  filePath?: string | null;
  payloadPatch?: Record<string, unknown>;
  keelPatch?: unknown;
  reason?: string;
}

export interface SendMailInput {
  from: string;
  to: string;
  subject: string;
  body: string;
  refItemId?: string | null;
  hop?: number;
}

function nowIso(): string {
  return new Date().toISOString();
}

function makeId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(6).toString("hex")}`;
}

function rowToItem<T extends Record<string, unknown> = Record<string, unknown>>(
  row: Record<string, unknown>,
): BoardItem<T> {
  return {
    id: String(row.id),
    zone: String(row.zone) as BoardZone,
    kind: String(row.kind),
    title: String(row.title),
    summary: String(row.summary),
    author: String(row.author),
    owner: row.owner ? String(row.owner) : null,
    ownerState: String(row.owner_state) as OwnerState,
    status: String(row.status) as ItemStatus,
    filePath: row.file_path ? String(row.file_path) : null,
    supersededBy: row.superseded_by ? String(row.superseded_by) : null,
    payload: JSON.parse(String(row.payload)) as T,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function rowToEvent(row: Record<string, unknown>): LedgerEvent {
  return {
    seq: Number(row.seq),
    id: String(row.id),
    at: String(row.at),
    actor: String(row.actor),
    kind: String(row.kind) as LedgerEventKind,
    refId: row.ref_id ? String(row.ref_id) : null,
    payload: JSON.parse(String(row.payload)) as Record<string, unknown>,
  };
}

export class BlackboardService {
  private readonly db: DatabaseSync;
  private readonly bus: KernelEventBus;
  private readonly keelNodes: KeelNodes;
  private transactionEvents: LedgerEvent[] | null = null;

  constructor(db: DatabaseSync, bus: KernelEventBus) {
    this.db = db;
    this.bus = bus;
    this.keelNodes = new KeelNodes(db);
  }

  /** People, the built-in secretary and agents registered with the secretary role may act on any card. */
  private isPrivilegedReleaser(actor: string): boolean {
    if (actor === "human-owner" || actor === "human" || actor === "tianqing-secretary") return true;
    const row = this.db.prepare("SELECT role FROM agents WHERE id = ?").get(actor) as { role?: string } | undefined;
    return row?.role === "secretary";
  }

  /** Run writes from other services in one transaction; records are broadcast after commit. */
  atomically<T>(write: () => T): T {
    return this.transaction(write);
  }

  /** Commit cards, structure and their ledger records before broadcasting any of them. */
  private transaction<T>(write: () => T): T {
    if (this.transactionEvents) return write();
    const events: LedgerEvent[] = [];
    this.db.exec("BEGIN IMMEDIATE");
    this.transactionEvents = events;
    let result: T;
    try {
      result = write();
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    } finally {
      this.transactionEvents = null;
    }
    for (const event of events) this.bus.publish(event);
    return result;
  }

  appendEvent(
    actor: string,
    kind: LedgerEventKind,
    payload: Record<string, unknown>,
    refId: string | null = null,
  ): LedgerEvent {
    const id = makeId("evt");
    const at = nowIso();
    const result = this.db
      .prepare(
        `INSERT INTO ledger_events (id, at, actor, kind, ref_id, payload)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(id, at, actor, kind, refId, JSON.stringify(payload));

    const event: LedgerEvent = {
      seq: Number(result.lastInsertRowid),
      id,
      at,
      actor,
      kind,
      refId,
      payload,
    };
    if (this.transactionEvents) this.transactionEvents.push(event);
    else this.bus.publish(event);
    return event;
  }

  setIntent(actor: string, title: string, summary: string, payload: Record<string, unknown> = {}): BoardItem {
    const current = this.getActiveIntent();
    const next = this.createItem({
      zone: "intent",
      kind: "project_intent",
      title,
      summary,
      author: actor,
      payload,
    });
    if (current) {
      this.supersedeItem(current.id, next.id, actor, "Updated project intent");
    }
    this.appendEvent(actor, "intent.set", { itemId: next.id, title, summary }, next.id);
    return next;
  }

  getActiveIntent(): BoardItem | null {
    const row = this.db
      .prepare(
        `SELECT * FROM board_items
         WHERE zone = 'intent' AND status = 'active'
         ORDER BY updated_at DESC LIMIT 1`,
      )
      .get() as Record<string, unknown> | undefined;
    return row ? rowToItem(row) : null;
  }

  createItem(input: CreateItemInput): BoardItem {
    return this.transaction(() => this.insertItem(input));
  }

  private insertItem(input: CreateItemInput): BoardItem {
    const id = makeId("item");
    const ts = nowIso();
    const payload = { ...input.payload };
    const rawKeel = input.keel ?? payload.keel;
    const node = rawKeel == null
      ? (input.kind === "milestone" ? this.keelNodes.prepare({ id, kind: input.kind }, {}) : null)
      : this.keelNodes.prepare({ id, kind: input.kind }, rawKeel);
    if (node && payload.keel == null) payload.keel = keelPayloadFromNode(node);
    this.db
      .prepare(
        `INSERT INTO board_items
         (id, zone, kind, title, summary, author, owner, owner_state, status, file_path, superseded_by, payload, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL, 'idle', 'active', ?, NULL, ?, ?, ?)`,
      )
      .run(
        id,
        input.zone,
        input.kind,
        input.title,
        input.summary,
        input.author,
        input.filePath ?? null,
        JSON.stringify(payload),
        ts,
        ts,
      );

    const item = this.getItem(id)!;
    this.appendEvent(
      input.author,
      input.zone === "proposals" ? "proposal.submitted" : "item.created",
      { zone: item.zone, kind: item.kind, title: item.title, filePath: item.filePath },
      item.id,
    );
    if (node) this.recordKeelChange(input.author, { itemId: id, before: null, after: node });
    return item;
  }

  openDivergence(
    actor: string,
    topic: string,
    summary: string,
    options: DivergenceOption[],
    extraPayload?: Record<string, unknown>,
  ): BoardItem<DivergencePayload> {
    if (options.length < 2) {
      throw new KernelError("A divergence requires at least two competing options.", 400, "INVALID_DIVERGENCE");
    }
    const refItemId =
      typeof extraPayload?.refItemId === "string" && extraPayload.refItemId.trim().length > 0
        ? extraPayload.refItemId.trim()
        : undefined;
    const payload: Record<string, unknown> = {
      ...(extraPayload ?? {}),
      topic,
      options,
    };
    if (refItemId) {
      payload.refItemId = refItemId;
      if (!payload.links) {
        payload.links = { derivedFrom: [refItemId] };
      }
    }
    const item = this.createItem({
      zone: "divergences",
      kind: "divergence",
      title: topic,
      summary,
      author: actor,
      payload,
    }) as BoardItem<DivergencePayload>;

    this.appendEvent(
      actor,
      "divergence.opened",
      {
        topic,
        optionCount: options.length,
        ...(refItemId ? { refItemId } : {}),
      },
      item.id,
    );
    return item;
  }

  amendItem(input: AmendItemInput): BoardItem {
    return this.transaction(() => this.updateItem(input));
  }

  private updateItem(input: AmendItemInput): BoardItem {
    const existing = this.getItem(input.itemId);
    if (!existing) {
      throw new KernelError(`Board item not found: ${input.itemId}`, 400, "ITEM_NOT_FOUND");
    }
    const payloadPatch = input.payloadPatch ? { ...input.payloadPatch } : undefined;
    let keelChange: KeelNodeChange | undefined;
    if (input.keelPatch !== undefined || payloadPatch?.keel !== undefined) {
      const raw = input.keelPatch !== undefined ? input.keelPatch : payloadPatch?.keel;
      const before = this.getKeelNode(existing.id);
      const after = raw === null
        ? null
        : this.keelNodes.prepare(existing, raw, input.keelPatch !== undefined ? before ?? undefined : undefined);
      keelChange = { itemId: existing.id, before, after };
    }
    const changesPayload = keelChange && input.keelPatch !== undefined
      ? {
          ...payloadPatch,
          keel: keelChange.after ? keelPayloadFromNode(keelChange.after, existing.payload.keel, input.keelPatch) : null,
        }
      : payloadPatch;
    const mergedPayload = changesPayload
      ? { ...existing.payload, ...changesPayload }
      : existing.payload;
    if (keelChange?.after === null) delete mergedPayload.keel;
    if (input.status && input.status !== "active" && mergedPayload.pendingEscalation) mergedPayload.pendingEscalation = null;
    const updatedAt = nowIso();
    this.db
      .prepare(
        `UPDATE board_items
         SET title = ?, summary = ?, status = ?, file_path = ?, payload = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        input.title ?? existing.title,
        input.summary ?? existing.summary,
        input.status ?? existing.status,
        input.filePath !== undefined ? input.filePath : existing.filePath,
        JSON.stringify(mergedPayload),
        updatedAt,
        existing.id,
      );

    const changes: Record<string, unknown> = {};
    if (input.title !== undefined) changes.title = input.title;
    if (input.summary !== undefined) changes.summary = input.summary;
    if (input.status !== undefined) changes.status = input.status;
    if (input.filePath !== undefined) changes.filePath = input.filePath;
    if (changesPayload && Object.keys(changesPayload).length > 0) {
      changes.payload = changesPayload;
    }

    this.appendEvent(
      input.actor,
      "item.amended",
      { reason: input.reason ?? "amend", changes },
      existing.id,
    );
    if (keelChange) this.recordKeelChange(input.actor, keelChange);
    return this.getItem(existing.id)!;
  }

  getKeelNode(itemId: string): KeelNodeMeta | null {
    return this.keelNodes.get(itemId);
  }

  listKeelNodes(): KeelNodeMeta[] {
    return this.keelNodes.list();
  }

  setKeelNode(itemId: string, actor: string, raw: unknown): KeelNodeMeta | null {
    return this.transaction(() => {
      const item = this.getItem(itemId);
      if (!item) throw new KernelError(`Board item not found: ${itemId}`, 400, "ITEM_NOT_FOUND");
      const before = this.getKeelNode(itemId);
      const after = raw === null ? null : this.keelNodes.prepare(item, raw);
      const current = this.recordKeelChange(actor, { itemId, before, after });
      const payload = { ...item.payload };
      if (current) payload.keel = keelPayloadFromNode(current, raw);
      else delete payload.keel;
      this.db.prepare("UPDATE board_items SET payload = ? WHERE id = ?").run(JSON.stringify(payload), itemId);
      return current;
    });
  }

  private recordKeelChange(actor: string, change: KeelNodeChange): KeelNodeMeta | null {
    const { itemId, before, after } = change;
    if (before && after && Object.entries(after).every(([key, value]) =>
      key === "updatedAt" || before[key as keyof KeelNodeMeta] === value)) return before;
    if (after) this.keelNodes.write(after);
    else if (before) this.keelNodes.remove(itemId);
    else return null;
    this.appendEvent(actor, after ? "keel.node.set" : "keel.node.removed", change, itemId);
    return after;
  }

  migrateLegacyKeelNodes(): void {
    this.transaction(() => {
      const migration = "keel-payload-to-nodes";
      if (this.db.prepare("SELECT 1 FROM schema_migrations WHERE name = ?").get(migration)) return;
      for (const node of legacyKeelNodes(this.listItems())) {
        this.recordKeelChange("keel-migration", { itemId: node.itemId, before: null, after: node, migrated: true });
      }
      this.db.prepare("INSERT INTO schema_migrations (name) VALUES (?)").run(migration);
    });
  }

  supersedeItem(oldId: string, newId: string, actor: string, reason: string): BoardItem {
    const existing = this.getItem(oldId);
    if (!existing) {
      throw new KernelError(`Board item not found: ${oldId}`, 400, "ITEM_NOT_FOUND");
    }
    this.db
      .prepare(
        `UPDATE board_items SET status = 'superseded', superseded_by = ?, updated_at = ?,
         payload = json_remove(payload, '$.pendingEscalation') WHERE id = ?`,
      )
      .run(newId, nowIso(), oldId);

    this.appendEvent(actor, "item.superseded", { oldId, newId, reason }, oldId);
    return this.getItem(oldId)!;
  }

  hasActiveChildren(itemId: string): boolean {
    const row = this.db
      .prepare(
        `SELECT b.id FROM keel_nodes AS k JOIN board_items AS b ON b.id = k.item_id
         WHERE k.parent_id = ? AND b.zone = 'tasks'
           AND b.status != 'archived' AND b.status != 'superseded'
         LIMIT 1`,
      )
      .get(itemId);
    return Boolean(row);
  }

  isLeafTaskClaimable(item: BoardItem): boolean {
    if (item.status !== "active") return false;
    const isMilestone = this.getKeelNode(item.id)?.spineKind === "milestone" || item.kind === "milestone";
    if (isMilestone) return false;
    if (this.hasActiveChildren(item.id)) return false;
    if (item.payload.needsApproval === true) return false;
    return true;
  }

  assertClaimableLeaf(item: BoardItem): void {
    if (item.status === "resolved") {
      throw new KernelError(`Slice ${item.id} is already resolved and cannot be claimed.`, 409);
    }
    if (item.status === "archived" || item.status === "superseded") {
      throw new KernelError(`Slice ${item.id} is ${item.status} and cannot be claimed.`, 409);
    }
    const isMilestone = this.getKeelNode(item.id)?.spineKind === "milestone" || item.kind === "milestone";
    if (isMilestone) {
      throw new KernelError(`Milestone ${item.id} cannot be claimed directly; claim a leaf task instead.`, 409);
    }
    if (this.hasActiveChildren(item.id)) {
      throw new KernelError(`Parent task ${item.id} has child tasks and cannot be claimed directly.`, 409);
    }
    if (item.payload.needsApproval === true) {
      throw new KernelError(`Subtask ${item.id} requires human approval before it can be claimed.`, 409);
    }
  }

  claimOwner(
    itemId: string,
    owner: string,
    state: OwnerState = "editing",
    meta: { self?: boolean; reason?: string } = {},
  ): BoardItem {
    assertValidOwnerState(state, "state");
    const existing = this.getItem(itemId);
    if (!existing) {
      throw new KernelError(`Board item not found: ${itemId}`, 400, "ITEM_NOT_FOUND");
    }
    this.assertClaimableLeaf(existing);
    if (existing.owner === owner && existing.ownerState === state) {
      return existing;
    }
    if (existing.owner && existing.owner !== owner && existing.ownerState !== "done") {
      throw new KernelError(
        `Slice ${itemId} is already owned by ${existing.owner} (${existing.ownerState}). Hand off before claiming.`,
        409,
        "SLICE_ALREADY_OWNED",
      );
    }
    return this.writeOwnership(existing, owner, owner, state, meta);
  }

  restoreOwnership(itemId: string, agentId: string, owner: string | null, state: OwnerState, reason: string): BoardItem | null {
    const item = this.getItem(itemId);
    if (!item || item.owner !== agentId || item.status !== "active") return item;
    if (item.owner === owner && item.ownerState === state) return item;
    return this.writeOwnership(item, agentId, owner, state, { reason });
  }

  private writeOwnership(
    item: BoardItem,
    actor: string,
    owner: string | null,
    state: OwnerState,
    meta: { self?: boolean; reason?: string } = {},
  ): BoardItem {
    return this.transaction(() => {
      const clearTransfer = state !== "waiting" || owner !== item.owner;
      this.db.prepare(`UPDATE board_items SET owner = ?, owner_state = ?, updated_at = ?,
        payload = CASE WHEN ? THEN json_remove(
          CASE WHEN json_extract(payload, '$.pendingEscalation') IS NOT NULL
            THEN json_set(payload, '$.pendingEscalation', NULL) ELSE payload END, '$.budgetWait') ELSE payload END WHERE id = ?`)
        .run(owner, state, nowIso(), Number(clearTransfer), item.id);
      if (owner === null) {
        this.appendEvent(actor, "owner.released", { previousOwner: item.owner, nextState: state }, item.id);
      } else {
        this.appendEvent(actor, "owner.claimed", {
          owner, state,
          ...(meta.self ? { self: true } : {}),
          ...(meta.reason ? { reason: meta.reason } : {}),
        }, item.id);
      }
      return this.getItem(item.id)!;
    });
  }

  waitForTransfer(item: BoardItem, pending: PendingEscalation): BoardItem {
    return this.transaction(() => {
      const actor = "tianqing-secretary";
      this.updateItem({ itemId: item.id, actor, reason: "task:wait-for-member", payloadPatch: { pendingEscalation: pending } });
      const waiting = this.restoreOwnership(item.id, pending.from, pending.from, "waiting", pending.reason)!;
      this.appendEvent(actor, "task.escalation_waiting", { ...pending }, item.id);
      return waiting;
    });
  }

  transferTask(itemId: string, transfer: TaskEscalation): BoardItem {
    return this.transaction(() => {
      const item = this.getItem(itemId);
      if (!item || item.owner !== transfer.from) throw new KernelError("Task owner changed.", 409);
      this.assertClaimableLeaf(item);
      const chain = Array.isArray(item.payload.escalationChain) ? item.payload.escalationChain : [];
      const actor = "tianqing-secretary";
      this.updateItem({
        itemId, actor, reason: "task:transfer",
        payloadPatch: {
          escalationChain: [...chain, transfer], pendingEscalation: null, rejectionCount: 0,
          rejectionAuthor: null, taskFailures: null, selfCheck: null, spotCheck: null, failedReviewers: [],
        },
      });
      const assigned = this.writeOwnership(item, actor, transfer.to, "editing", { reason: transfer.reason });
      this.appendEvent(actor, "task.escalated", { ...transfer }, itemId);
      return assigned;
    });
  }

  /** Submissions, change requests and failed acceptance checks on a task, oldest first. */
  taskHistory(itemId: string): TaskHistoryEntry[] {
    const rows = this.db.prepare(`SELECT * FROM ledger_events
      WHERE ref_id = ? AND kind IN ('item.submitted', 'item.reviewed', 'review.check') ORDER BY seq`)
      .all(itemId) as Record<string, unknown>[];
    const entries: TaskHistoryEntry[] = [];
    for (const event of rows.map(rowToEvent)) {
      const { payload } = event;
      let entry: TaskHistoryEntry | null = null;
      if (event.kind === "item.submitted") {
        entry = { at: event.at, kind: "submitted", by: event.actor, text: String(payload.summary ?? "") };
        const last = entries.at(-1);
        // A self-check saves its changes as a second submission with the same summary.
        if (last?.kind === "submitted" && last.by === entry.by && last.text === entry.text) continue;
      } else if (event.kind === "item.reviewed" && payload.verdict === "changes" && !payload.check) {
        entry = { at: event.at, kind: "changes", by: String(payload.by ?? event.actor), text: String(payload.comment || "No comment") };
      } else if (event.kind === "review.check" && payload.passed === false) {
        const exit = payload.exitCode === null || payload.exitCode === undefined ? "timed out" : `exit code ${String(payload.exitCode)}`;
        const tail = String(payload.outputTail ?? "").trim().split(/\r?\n/).filter(Boolean).at(-1) ?? "";
        entry = { at: event.at, kind: "check_failed", by: event.actor, text: `${String(payload.command ?? "")} (${exit})${tail ? `: ${tail}` : ""}` };
      }
      if (entry) entries.push(entry);
    }
    return entries;
  }

  rejectionReasons(itemId: string): string[] {
    const rows = this.db.prepare(`SELECT json_extract(payload, '$.comment') AS comment FROM ledger_events
      WHERE ref_id = ? AND kind = 'item.reviewed' AND json_extract(payload, '$.verdict') = 'changes'
      ORDER BY seq`).all(itemId);
    return rows.map((row) => String(row.comment || "No comment"));
  }

  releaseOwner(itemId: string, actor: string, nextState: OwnerState = "done"): BoardItem {
    assertValidOwnerState(nextState, "nextState");
    const existing = this.getItem(itemId);
    if (!existing) {
      throw new KernelError(`Board item not found: ${itemId}`, 400, "ITEM_NOT_FOUND");
    }
    if (existing.owner && existing.owner !== actor && !this.isPrivilegedReleaser(actor)) {
      throw new KernelError(
        `Only current owner (${existing.owner}), human, or secretary can release slice ${itemId}.`,
        403,
      );
    }
    return this.writeOwnership(existing, actor, null, nextState);
  }

  /** The card, its submission record and the automatic approval are written together and announced after commit. */
  submitItem(
    itemId: string,
    actor: string,
    summary: string,
    options: { skipReview?: boolean; runId?: string; mergeFailed?: boolean; commitSha?: string | null } = {},
  ): { item: BoardItem; event: LedgerEvent } {
    return this.transaction(() => this.writeSubmission(itemId, actor, summary, options));
  }

  private writeSubmission(
    itemId: string,
    actor: string,
    summary: string,
    options: { skipReview?: boolean; runId?: string; mergeFailed?: boolean; commitSha?: string | null },
  ): { item: BoardItem; event: LedgerEvent } {
    const existing = this.getItem(itemId);
    if (!existing) {
      throw new KernelError(`Board item not found: ${itemId}`, 400, "ITEM_NOT_FOUND");
    }
    if (existing.status === "resolved") {
      throw new KernelError(`Slice ${itemId} is already resolved.`, 409, "ITEM_ALREADY_RESOLVED");
    }
    if (existing.owner && existing.owner !== actor && !this.isPrivilegedReleaser(actor)) {
      throw new KernelError(`Slice ${itemId} is owned by ${existing.owner}, not ${actor}.`, 403, "NOT_SLICE_OWNER");
    }

    const skipReview = !options.mergeFailed && (options.skipReview ?? existing.payload.skipReview === true);
    const ref = { version: submissionRef(existing).version + 1, commitSha: options.commitSha ?? null };
    const now = nowIso();
    const nextPayload: Record<string, unknown> = {
      ...existing.payload,
      // A submission that failed to merge still needs work, so a pending transfer stays.
      ...(existing.payload.pendingEscalation && !options.mergeFailed ? { pendingEscalation: null } : {}),
      ...(existing.payload.reviewWait ? { reviewWait: null } : {}),
      ...(existing.payload.environmentWait ? { environmentWait: null } : {}),
      ...(existing.payload.budgetWait ? { budgetWait: null } : {}),
      lastSubmission: {
        ...ref,
        by: actor,
        summary,
        runId: options.runId ?? null,
        at: now,
      },
    };

    delete nextPayload.reviewFailures;
    delete nextPayload.environmentFailures;
    delete nextPayload.reviewStalled;

    if (options.mergeFailed) {
      // Conflict handling may already have queued the owner to fix the merge.
      this.db.prepare("UPDATE board_items SET payload = ?, updated_at = ? WHERE id = ?")
        .run(JSON.stringify(nextPayload), now, itemId);
    } else if (skipReview) {
      nextPayload.lastReview = {
        ...ref,
        verdict: "approve",
        comment: "skipReview enabled",
        by: "auto",
        at: now,
      };
      this.db
        .prepare(
          `UPDATE board_items
           SET status = 'resolved', owner = NULL, owner_state = 'done', payload = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(JSON.stringify(nextPayload), now, itemId);
    } else {
      this.db
        .prepare(
          `UPDATE board_items
           SET owner = ?, owner_state = 'reviewing', payload = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(actor, JSON.stringify(nextPayload), now, itemId);
    }

    const event = this.appendEvent(
      actor,
      "item.submitted",
      { summary, runId: options.runId ?? null, skipReview, ...ref },
      itemId,
    );

    if (skipReview) {
      this.appendEvent(
        "human-owner",
        "owner.released",
        { previousOwner: existing.owner ?? actor, nextState: "done" },
        itemId,
      );
      this.appendEvent(
        "human-owner",
        "item.reviewed",
        { verdict: "approve", comment: "skipReview enabled", auto: true, ...ref },
        itemId,
      );
    }

    return { item: this.getItem(itemId)!, event };
  }

  reviewItem(
    itemId: string,
    verdict: ReviewVerdict,
    comment = "",
    actor = "human-owner",
    extra: { rejectionCount?: number; check?: boolean } = {},
  ): { item: BoardItem; event: LedgerEvent; previousOwner: string | null } {
    if (verdict !== "approve" && verdict !== "changes") {
      throw new KernelError(`Invalid review verdict: ${String(verdict)}`, 400, "INVALID_VERDICT");
    }
    const existing = this.getItem(itemId);
    if (!existing) {
      throw new KernelError(`Board item not found: ${itemId}`, 400, "ITEM_NOT_FOUND");
    }
    if (existing.status === "resolved") {
      throw new KernelError(`Slice ${itemId} is already resolved.`, 409, "ITEM_ALREADY_RESOLVED");
    }
    if (existing.ownerState !== "reviewing") {
      throw new KernelError(
        `Slice ${itemId} is not awaiting review (current ownerState=${existing.ownerState}).`,
        409,
        "ITEM_NOT_REVIEWING",
      );
    }
    if (verdict === "changes" && !existing.owner) {
      throw new KernelError(
        `Slice ${itemId} has no owner to request changes from.`,
        409,
        "ITEM_NO_OWNER",
      );
    }

    const previousOwner = existing.owner;
    const now = nowIso();
    const nextPayload: Record<string, unknown> = {
      ...existing.payload,
      ...(existing.payload.pendingEscalation ? { pendingEscalation: null } : {}),
      lastReview: {
        ...submissionRef(existing),
        verdict,
        comment,
        by: actor,
        at: now,
      },
    };

    if (verdict === "approve") {
      this.db
        .prepare(
          `UPDATE board_items
           SET status = 'resolved', owner = NULL, owner_state = 'done', payload = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(JSON.stringify(nextPayload), now, itemId);
      if (previousOwner) {
        this.appendEvent(actor, "owner.released", { previousOwner, nextState: "done" }, itemId);
      }
    } else {
      this.db
        .prepare(
          `UPDATE board_items
           SET status = 'active', owner_state = 'editing', payload = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(JSON.stringify(nextPayload), now, itemId);
    }

    const event = this.appendEvent(
      actor,
      "item.reviewed",
      {
        verdict,
        comment,
        previousOwner,
        by: actor,
        ...submissionRef(existing),
        ...(extra.rejectionCount !== undefined ? { rejectionCount: extra.rejectionCount } : {}),
        ...(extra.check ? { check: true } : {}),
      },
      itemId,
    );

    return { item: this.getItem(itemId)!, event, previousOwner };
  }

  approveSubtask(itemId: string, actor = "human-owner"): BoardItem {
    const existing = this.getItem(itemId);
    if (!existing) {
      throw new KernelError(`Board item not found: ${itemId}`, 400, "ITEM_NOT_FOUND");
    }
    return this.amendItem({
      itemId,
      actor,
      payloadPatch: { needsApproval: false },
      reason: "approve-subtask",
    });
  }

  addArtifact(input: {
    itemId: string;
    actor: string;
    title: string;
    kind?: ArtifactKind;
    body?: string;
    path?: string;
    runId?: string;
  }): { artifact: BoardItem; event: LedgerEvent } {
    const parent = this.getItem(input.itemId);
    if (!parent) {
      throw new KernelError(`Board item not found: ${input.itemId}`, 400, "ITEM_NOT_FOUND");
    }
    const artifactKind = input.kind ?? (input.path ? inferArtifactKind(input.path) : "note");
    if (!VALID_ARTIFACT_KINDS.has(artifactKind)) {
      throw new KernelError(`Invalid artifact kind: ${String(artifactKind)}`, 400, "INVALID_ARTIFACT_KIND");
    }

    const normalizedPath = input.path ? normalizeArtifactPath(input.path) : null;
    const existingSamePath = normalizedPath
      ? this.getArtifactsForItem(input.itemId).find(
          (a) => a.status === "active" && a.filePath && normalizeArtifactPath(a.filePath) === normalizedPath,
        )
      : undefined;

    if (existingSamePath) {
      const prevRunIds = Array.isArray(existingSamePath.payload.runIds)
        ? (existingSamePath.payload.runIds as unknown[]).filter((id): id is string => typeof id === "string")
        : typeof existingSamePath.payload.runId === "string"
          ? [existingSamePath.payload.runId]
          : [];
      const nextRunIds =
        input.runId && !prevRunIds.includes(input.runId) ? [...prevRunIds, input.runId] : prevRunIds;
      const nextSummary = input.body ?? (input.path ? `File: ${input.path}` : existingSamePath.summary);
      const nextPayload: Record<string, unknown> = {
        ...existingSamePath.payload,
        artifactKind,
        body: input.body ?? existingSamePath.payload.body ?? null,
        runId: input.runId ?? existingSamePath.payload.runId ?? null,
        runIds: nextRunIds,
      };
      const now = nowIso();
      this.db
        .prepare(
          `UPDATE board_items
           SET kind = ?, title = ?, summary = ?, file_path = ?, payload = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          artifactKind,
          input.title || existingSamePath.title,
          nextSummary,
          input.path ?? existingSamePath.filePath,
          JSON.stringify(nextPayload),
          now,
          existingSamePath.id,
        );
      const artifact = this.getItem(existingSamePath.id)!;
      const event = this.appendEvent(
        input.actor,
        "artifact.added",
        {
          artifactId: artifact.id,
          title: artifact.title,
          kind: artifactKind,
          path: input.path ?? null,
          runId: input.runId ?? null,
          updated: true,
        },
        input.itemId,
      );
      return { artifact, event };
    }

    const artifact = this.createItem({
      zone: "artifacts",
      kind: artifactKind,
      title: input.title,
      summary: input.body ?? (input.path ? `File: ${input.path}` : ""),
      author: input.actor,
      filePath: input.path ?? null,
      payload: {
        artifactKind,
        body: input.body ?? null,
        runId: input.runId ?? null,
        runIds: input.runId ? [input.runId] : [],
        links: { derivedFrom: [input.itemId] },
      },
    });
    const event = this.appendEvent(
      input.actor,
      "artifact.added",
      {
        artifactId: artifact.id,
        title: artifact.title,
        kind: artifactKind,
        path: input.path ?? null,
        runId: input.runId ?? null,
      },
      input.itemId,
    );
    return { artifact, event };
  }

  createSubtask(
    parentItemId: string,
    actor: string,
    title: string,
    body = "",
    options: { autoApprove?: boolean } = {},
  ): BoardItem {
    const parent = this.getItem(parentItemId);
    if (!parent) {
      throw new KernelError(`Parent item not found: ${parentItemId}`, 400, "ITEM_NOT_FOUND");
    }
    const inheritedAutonomy =
      parent.payload.autonomy && typeof parent.payload.autonomy === "object"
        ? { ...(parent.payload.autonomy as Record<string, unknown>) }
        : undefined;
    return this.createItem({
      zone: "tasks",
      kind: "task",
      title,
      summary: body,
      author: actor,
      keel: { parentId: parentItemId, spineKind: "task" },
      payload: {
        needsApproval: options.autoApprove ? false : true,
        ...(inheritedAutonomy ? { autonomy: inheritedAutonomy } : {}),
        keel: { parent: parentItemId, kind: "task" },
        links: { derivedFrom: [parentItemId] },
      },
    });
  }

  /** One-time idempotent migration: legacy tasks marked ownerState='done' before review loop become resolved. */
  migrateLegacyDoneTasks(): number {
    const legacy = this.db
      .prepare(
        `SELECT id, owner FROM board_items
         WHERE zone = 'tasks' AND status = 'active' AND owner_state = 'done'`,
      )
      .all() as Array<{ id: string; owner: string | null }>;
    const now = nowIso();
    for (const row of legacy) {
      this.db
        .prepare(`UPDATE board_items SET status = 'resolved', owner = NULL, updated_at = ? WHERE id = ?`)
        .run(now, row.id);
      this.appendEvent(
        "keel-migration",
        "item.reviewed",
        { verdict: "approve", comment: "Migrated legacy completed task", auto: true, migrated: true },
        row.id,
      );
    }
    return legacy.length;
  }

  getArtifactsForItem(itemId: string): BoardItem[] {
    const allArtifacts = this.listItems({ zone: "artifacts" });
    return allArtifacts.filter((item) => {
      const links = item.payload.links as { derivedFrom?: unknown } | undefined;
      return Array.isArray(links?.derivedFrom) && links.derivedFrom.includes(itemId);
    });
  }

  getKeelContext(item: BoardItem): { parentTitle: string | null; siblingTitles: string[] } {
    const parentId = this.getKeelNode(item.id)?.parentId;
    if (!parentId) {
      return { parentTitle: null, siblingTitles: [] };
    }
    const parent = this.getItem(parentId);
    const rows = this.db
      .prepare(
        `SELECT b.title FROM keel_nodes AS k JOIN board_items AS b ON b.id = k.item_id
         WHERE k.parent_id = ? AND b.id != ? AND b.status != 'archived' AND b.status != 'superseded'
         ORDER BY b.created_at ASC LIMIT 20`,
      )
      .all(parentId, item.id) as Array<{ title: string }>;
    return {
      parentTitle: parent?.title ?? null,
      siblingTitles: rows.map((r) => String(r.title)),
    };
  }

  /** keepTransfer leaves a pending move to a higher tier member in place. */
  flagBlocked(itemId: string, actor: string, reason: string, options: { keepTransfer?: boolean } = {}): LedgerEvent {
    const existing = this.getItem(itemId);
    if (!existing) {
      throw new KernelError(`Board item not found: ${itemId}`, 400, "ITEM_NOT_FOUND");
    }
    const cleared = options.keepTransfer
      ? "'$.environmentWait', '$.reviewWait', '$.budgetWait'"
      : "'$.pendingEscalation', '$.environmentWait', '$.reviewWait', '$.budgetWait'";
    this.db
      .prepare(`UPDATE board_items SET owner_state = 'waiting', updated_at = ?,
        payload = json_remove(payload, ${cleared}) WHERE id = ?`)
      .run(nowIso(), itemId);
    return this.appendEvent(actor, "task.blocked", { title: existing.title, reason }, itemId);
  }

  flagHighlight(itemId: string, actor: string, note: string): LedgerEvent {
    const existing = this.getItem(itemId);
    if (!existing) {
      throw new KernelError(`Board item not found: ${itemId}`, 400, "ITEM_NOT_FOUND");
    }
    return this.appendEvent(actor, "highlight.flagged", { title: existing.title, note }, itemId);
  }

  sendMail(input: SendMailInput): LedgerEvent {
    return this.appendEvent(
      input.from,
      "mail.sent",
      {
        from: input.from,
        to: input.to,
        subject: input.subject,
        body: input.body,
        hop: input.hop ?? 0,
      },
      input.refItemId ?? null,
    );
  }

  getInbox(agentId: string, limit = 20): LedgerEvent[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM ledger_events
         WHERE kind = 'mail.sent' AND json_extract(payload, '$.to') = ?
         ORDER BY seq DESC LIMIT ?`,
      )
      .all(agentId, limit) as Record<string, unknown>[];
    return rows.map(rowToEvent).reverse();
  }

  getItem(id: string): BoardItem | null {
    const row = this.db.prepare(`SELECT * FROM board_items WHERE id = ?`).get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? rowToItem(row) : null;
  }

  listItems(filter: { zone?: string; status?: string; owner?: string } = {}): BoardItem[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (filter.zone) {
      clauses.push("zone = ?");
      params.push(filter.zone);
    }
    if (filter.status) {
      clauses.push("status = ?");
      params.push(filter.status);
    }
    if (filter.owner) {
      clauses.push("owner = ?");
      params.push(filter.owner);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .prepare(`SELECT * FROM board_items ${where} ORDER BY updated_at DESC`)
      .all(...params) as Record<string, unknown>[];
    return rows.map((row) => rowToItem(row));
  }

  latestItemEvent(itemId: string, kind: LedgerEvent["kind"]): LedgerEvent | null {
    const row = this.db.prepare(
      "SELECT * FROM ledger_events WHERE ref_id = ? AND kind = ? ORDER BY seq DESC LIMIT 1",
    ).get(itemId, kind) as Record<string, unknown> | undefined;
    return row ? rowToEvent(row) : null;
  }

  handleBriefings(itemId: string, actor: string, note: string, briefingId?: string): void {
    this.transaction(() => {
      const rows = this.db.prepare(`UPDATE briefings SET status = 'handled'
        WHERE ref_item_id = ? AND status = 'open' AND (? IS NULL OR id = ?) RETURNING id`)
        .all(itemId, briefingId ?? null, briefingId ?? null) as Array<{ id: string }>;
      for (const row of rows) {
        this.appendEvent(actor, "briefing.handled", { briefingId: row.id, note }, itemId);
      }
    });
  }

  listEvents(afterSeq = 0, limit = 100): LedgerEvent[] {
    const rows = this.db
      .prepare(`SELECT * FROM ledger_events WHERE seq > ? ORDER BY seq ASC LIMIT ?`)
      .all(afterSeq, limit) as Record<string, unknown>[];
    return rows.map(rowToEvent);
  }
}
