import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type {
  BoardItem,
  BoardZone,
  DivergenceOption,
  DivergencePayload,
  ItemStatus,
  LedgerEvent,
  LedgerEventKind,
  OwnerState,
} from "@keel/shared";
import type { KernelEventBus } from "./event-bus.ts";

export interface CreateItemInput {
  zone: BoardZone;
  kind: string;
  title: string;
  summary: string;
  author: string;
  filePath?: string | null;
  payload?: Record<string, unknown>;
}

export interface AmendItemInput {
  itemId: string;
  actor: string;
  title?: string;
  summary?: string;
  status?: ItemStatus;
  filePath?: string | null;
  payloadPatch?: Record<string, unknown>;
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

  constructor(db: DatabaseSync, bus: KernelEventBus) {
    this.db = db;
    this.bus = bus;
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
    this.bus.publish(event);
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
    const id = makeId("item");
    const ts = nowIso();
    const payload = input.payload ?? {};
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
    return item;
  }

  openDivergence(
    actor: string,
    topic: string,
    summary: string,
    options: DivergenceOption[],
  ): BoardItem<DivergencePayload> {
    if (options.length < 2) {
      throw new Error("A divergence requires at least two competing options.");
    }
    const item = this.createItem({
      zone: "divergences",
      kind: "divergence",
      title: topic,
      summary,
      author: actor,
      payload: { topic, options },
    }) as BoardItem<DivergencePayload>;

    this.appendEvent(actor, "divergence.opened", { topic, optionCount: options.length }, item.id);
    return item;
  }

  amendItem(input: AmendItemInput): BoardItem {
    const existing = this.getItem(input.itemId);
    if (!existing) {
      throw new Error(`Board item not found: ${input.itemId}`);
    }
    const mergedPayload = input.payloadPatch
      ? { ...existing.payload, ...input.payloadPatch }
      : existing.payload;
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

    this.appendEvent(
      input.actor,
      "item.amended",
      { reason: input.reason ?? "amend", changes: { title: input.title, status: input.status } },
      existing.id,
    );
    return this.getItem(existing.id)!;
  }

  supersedeItem(oldId: string, newId: string, actor: string, reason: string): BoardItem {
    const existing = this.getItem(oldId);
    if (!existing) {
      throw new Error(`Board item not found: ${oldId}`);
    }
    this.db
      .prepare(
        `UPDATE board_items SET status = 'superseded', superseded_by = ?, updated_at = ? WHERE id = ?`,
      )
      .run(newId, nowIso(), oldId);

    this.appendEvent(actor, "item.superseded", { oldId, newId, reason }, oldId);
    return this.getItem(oldId)!;
  }

  claimOwner(itemId: string, owner: string, state: OwnerState = "editing"): BoardItem {
    const existing = this.getItem(itemId);
    if (!existing) {
      throw new Error(`Board item not found: ${itemId}`);
    }
    if (existing.owner && existing.owner !== owner && existing.ownerState !== "done") {
      throw new Error(
        `Slice ${itemId} is already owned by ${existing.owner} (${existing.ownerState}). Hand off before claiming.`,
      );
    }
    this.db
      .prepare(`UPDATE board_items SET owner = ?, owner_state = ?, updated_at = ? WHERE id = ?`)
      .run(owner, state, nowIso(), itemId);

    this.appendEvent(owner, "owner.claimed", { owner, state }, itemId);
    return this.getItem(itemId)!;
  }

  releaseOwner(itemId: string, actor: string, nextState: OwnerState = "done"): BoardItem {
    const existing = this.getItem(itemId);
    if (!existing) {
      throw new Error(`Board item not found: ${itemId}`);
    }
    this.db
      .prepare(`UPDATE board_items SET owner = NULL, owner_state = ?, updated_at = ? WHERE id = ?`)
      .run(nextState, nowIso(), itemId);

    this.appendEvent(actor, "owner.released", { previousOwner: existing.owner, nextState }, itemId);
    return this.getItem(itemId)!;
  }

  flagBlocked(itemId: string, actor: string, reason: string): LedgerEvent {
    const existing = this.getItem(itemId);
    if (!existing) {
      throw new Error(`Board item not found: ${itemId}`);
    }
    return this.appendEvent(actor, "task.blocked", { title: existing.title, reason }, itemId);
  }

  flagHighlight(itemId: string, actor: string, note: string): LedgerEvent {
    const existing = this.getItem(itemId);
    if (!existing) {
      throw new Error(`Board item not found: ${itemId}`);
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

  listEvents(afterSeq = 0, limit = 100): LedgerEvent[] {
    const rows = this.db
      .prepare(`SELECT * FROM ledger_events WHERE seq > ? ORDER BY seq ASC LIMIT ?`)
      .all(afterSeq, limit) as Record<string, unknown>[];
    return rows.map(rowToEvent);
  }
}
