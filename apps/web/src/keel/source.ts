import type { BoardItem, DivergencePayload, LedgerEvent, OwnerState } from "@keel/shared";
import type { AgentRun } from "../store/society";
import { rollUp, type KeelLane, type KeelNode, type KeelState, type KeelTree } from "./model";

/**
 * Reading convention (frontend proposal, not yet a kernel contract):
 *   payload.keel = { kind?: "milestone", parent?: itemId, order?: number, lane?: "side" | "experiment", tag?: string }
 * Cards without it hang under one "current" milestone, so today's board still draws honestly.
 */
interface KeelHints {
  kind?: "milestone";
  parent?: string;
  order?: number;
  lane?: "side" | "experiment";
  tag?: string;
}

function hints(item: BoardItem): KeelHints {
  const raw = item.payload.keel;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const r = raw as Record<string, unknown>;
  return {
    kind: r.kind === "milestone" ? "milestone" : undefined,
    parent: typeof r.parent === "string" ? r.parent : undefined,
    order: typeof r.order === "number" ? r.order : undefined,
    lane: r.lane === "side" || r.lane === "experiment" ? r.lane : undefined,
    tag: typeof r.tag === "string" ? r.tag : undefined,
  };
}

function stateOf(item: BoardItem, running: Record<string, AgentRun>): KeelState {
  if (item.status === "archived") return "abandoned";
  if (item.status === "resolved" || item.ownerState === "done") return "done";
  if (item.owner) return running[item.owner]?.sliceId === item.id ? "running" : "claimed";
  return "todo";
}

const CURRENT_ID = "keel:current";

export function deriveFromBoard(items: Map<string, BoardItem>, running: Record<string, AgentRun>): KeelTree {
  const all = [...items.values()];
  const intent = all.find((i) => i.zone === "intent" && i.status === "active");

  // Experiment tasks are known from the divergence that spawned them.
  const experimentOf = new Map<string, BoardItem>();
  for (const item of all) {
    if (item.zone !== "divergences") continue;
    const taskId = (item.payload as DivergencePayload).resolution?.experimentTaskId;
    if (taskId) experimentOf.set(taskId, item);
  }

  const cards = all.filter(
    (i) => (i.zone === "tasks" || experimentOf.has(i.id) || hints(i).kind === "milestone") && i.status !== "superseded" && !(i.status === "archived" && !experimentOf.has(i.id) && !hints(i).lane),
  );
  const nodes = new Map<string, KeelNode>();
  const order = new Map<string, number>();
  for (const item of cards) {
    const h = hints(item);
    const lane: KeelLane = h.lane ?? (experimentOf.has(item.id) ? "experiment" : "main");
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
          ? `来自分歧「${experimentOf.get(item.id)?.title ?? ""}」· 不汇回即放弃`
          : lane === "side"
            ? "支线 · 做完汇回主线"
            : undefined,
      children: [],
      branches: [],
    });
    order.set(item.id, h.order ?? Date.parse(item.createdAt));
  }

  const current: KeelNode = { id: CURRENT_ID, kind: "milestone", title: "当前任务", tag: "当前", state: "todo", lane: "main", children: [], branches: [] };
  const milestones: KeelNode[] = [];
  const byOrder = (a: KeelNode, b: KeelNode) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0);

  for (const item of cards.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0))) {
    const node = nodes.get(item.id)!;
    const parentId = hints(item).parent;
    const parent = parentId ? nodes.get(parentId) : undefined;
    if (node.kind === "milestone" && !parent) {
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
    title: intent?.title ?? "还没有原始构想",
    itemId: intent?.id,
    state: "todo",
    lane: "main",
    children: ribs,
    branches: [],
  };
  return { root: rollUp(root), goal: { title: "目标", caption: "主线清单尚未入内核" }, sample: false };
}

/* ───────── Replay: the board as it stood after event #seq ───────── */

export interface Snapshot {
  items: Map<string, BoardItem>;
  running: Record<string, AgentRun>;
}

/**
 * Rebuild who held what at `seq` by folding the ledger over today's cards.
 * Titles and payloads come from the current board; existence, ownership, supersession
 * and runs come from the events, which is all the keel needs.
 */
export function snapshotAt(items: Map<string, BoardItem>, history: LedgerEvent[], seq: number): Snapshot {
  const createdAt = new Map<string, number>();
  for (const event of history) {
    if ((event.kind === "item.created" || event.kind === "intent.set" || event.kind === "divergence.opened" || event.kind === "proposal.submitted") && event.refId && !createdAt.has(event.refId)) {
      createdAt.set(event.refId, event.seq);
    }
  }
  const state = new Map<string, { owner: string | null; ownerState: OwnerState; superseded: boolean; resolution: boolean }>();
  const running: Record<string, AgentRun> = {};
  for (const event of history) {
    if (event.seq > seq) break;
    const id = event.refId;
    const cur = id ? (state.get(id) ?? { owner: null, ownerState: "idle" as OwnerState, superseded: false, resolution: false }) : null;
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
        running[event.actor] = { runId: String(event.payload.runId ?? ""), sliceId: (event.payload.sliceId as string | null) ?? null, startedAt: event.at };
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
      status: s?.superseded ? "superseded" : item.zone === "divergences" ? (s?.resolution ? item.status : "active") : item.status === "archived" ? item.status : "active",
      payload: item.zone === "divergences" && !s?.resolution && payload.resolution ? { ...payload, resolution: undefined } : item.payload,
    });
  }
  return { items: past, running };
}
