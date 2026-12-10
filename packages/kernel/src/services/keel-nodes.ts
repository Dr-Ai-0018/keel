import type { DatabaseSync } from "node:sqlite";
import {
  defaultKeelNodeFields,
  keelParentCycles,
  readItemLinks,
  readKeelNodeFields,
  validateKeelNodeLinks,
  type BoardItem,
  type DivergencePayload,
  type KeelNodeFields,
  type KeelNodeMeta,
} from "@keel/shared";
import { KernelError } from "../infrastructure/errors.ts";

const readNode = `SELECT item_id AS itemId, spine_kind AS spineKind, parent_id AS parentId,
  sort_order AS "order", lane, tag, merge_into_id AS mergeIntoId, branch_state AS branchState,
  branch_name AS branchName, updated_at AS updatedAt FROM keel_nodes`;

export class KeelNodes {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  get(itemId: string): KeelNodeMeta | null {
    const row = this.db.prepare(`${readNode} WHERE item_id = ?`).get(itemId) as KeelNodeMeta | undefined;
    return row ? { ...row } : null;
  }

  list(): KeelNodeMeta[] {
    const rows = this.db.prepare(`${readNode} ORDER BY item_id`).all() as unknown as KeelNodeMeta[];
    return rows.map((row) => ({ ...row }));
  }

  prepare(item: Pick<BoardItem, "id" | "kind">, raw: unknown, base?: KeelNodeFields): KeelNodeMeta {
    const { fields, issues } = readKeelNodeFields(raw);
    const node = {
      ...defaultKeelNodeFields(item.kind),
      ...base,
      ...fields,
      itemId: item.id,
      updatedAt: new Date().toISOString(),
    };
    const exists = this.db.prepare("SELECT 1 FROM board_items WHERE id = ?");
    const issue = issues[0] ?? validateKeelNodeLinks(
      node,
      (id) => id === item.id || Boolean(exists.get(id)),
      (id) => this.get(id)?.parentId ?? null,
    );
    if (issue) throw new KernelError(`Invalid keel field: ${issue.field} (${issue.code})`, 400, issue.code);
    return node;
  }

  write(node: KeelNodeMeta): void {
    this.db.prepare(
      `INSERT INTO keel_nodes (item_id, spine_kind, parent_id, sort_order, lane, tag, merge_into_id,
         branch_state, branch_name, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(item_id) DO UPDATE SET spine_kind = excluded.spine_kind, parent_id = excluded.parent_id,
         sort_order = excluded.sort_order, lane = excluded.lane, tag = excluded.tag,
         merge_into_id = excluded.merge_into_id, branch_state = excluded.branch_state,
         branch_name = excluded.branch_name, updated_at = excluded.updated_at`,
    ).run(node.itemId, node.spineKind, node.parentId, node.order, node.lane, node.tag, node.mergeIntoId,
      node.branchState, node.branchName, node.updatedAt);
  }

  remove(itemId: string): void {
    this.db.prepare("DELETE FROM keel_nodes WHERE item_id = ?").run(itemId);
  }
}

/** Use the origin slice when a divergence was filed from a task. Older standalone divergences have none. */
export function divergenceSource(
  divergence: BoardItem,
  parentId: string | null,
  findItem: (id: string) => BoardItem | null | undefined,
): string | null {
  for (const id of [parentId, divergence.payload.refItemId, ...(readItemLinks(divergence).derivedFrom ?? [])]) {
    if (typeof id !== "string" || id === divergence.id) continue;
    const item = findItem(id);
    if (item?.zone === "tasks" || item?.kind === "milestone") return id;
  }
  return null;
}

/** Import valid legacy fields, repairing only edges that cannot exist in the new graph. */
export function legacyKeelNodes(items: BoardItem[]): KeelNodeMeta[] {
  const itemsById = new Map(items.map((item) => [item.id, item]));
  const nodes = new Map<string, KeelNodeMeta>();
  for (const item of items) {
    if (item.payload.keel == null) continue;
    const raw = item.payload.keel;
    const hint = raw && typeof raw === "object" && (raw as { kind?: unknown }).kind === "subtask"
      ? { ...raw, kind: "task" }
      : raw;
    const { fields, issues } = readKeelNodeFields(hint);
    if (issues.some((issue) => issue.field === "keel")) continue;
    const node = { ...defaultKeelNodeFields(item.kind), ...fields, itemId: item.id, updatedAt: item.updatedAt };
    if (node.parentId && !itemsById.has(node.parentId)) node.parentId = null;
    if (node.mergeIntoId && !itemsById.has(node.mergeIntoId)) node.mergeIntoId = null;
    nodes.set(item.id, node);
  }
  for (const divergence of items) {
    if (divergence.zone !== "divergences") continue;
    const experimentId = (divergence.payload as DivergencePayload).resolution?.experimentTaskId;
    const experiment = experimentId ? itemsById.get(experimentId) : undefined;
    if (!experiment) continue;
    const existing = nodes.get(experiment.id);
    const parentId = divergenceSource(divergence, nodes.get(divergence.id)?.parentId ?? null, (id) => itemsById.get(id));
    const { fields } = readKeelNodeFields(experiment.payload.keel);
    nodes.set(experiment.id, {
      ...defaultKeelNodeFields(experiment.kind),
      ...existing,
      lane: fields.lane ?? "experiment",
      parentId: existing?.parentId ?? parentId,
      itemId: experiment.id,
      updatedAt: experiment.updatedAt,
    });
  }
  const parents = new Map<string, string>();
  for (const node of nodes.values()) if (node.parentId) parents.set(node.itemId, node.parentId);
  for (const id of keelParentCycles(parents)) nodes.get(id)!.parentId = null;
  return [...nodes.values()];
}
