import { expect, test } from "@playwright/test";
import { defaultKeelNodeFields, type BoardItem, type KeelNodeMeta, type LedgerEvent } from "@keel/shared";
import { applyKeelEvents, deriveFromBoard, snapshotAt } from "../src/keel/source";
import type { KeelNode } from "../src/keel/model";

/** Pure unit tests for the board → keel adapter; they never open a page. */

let clock = 0;
function card(id: string, extra: Partial<BoardItem> & { keel?: unknown } = {}): BoardItem {
  clock += 1;
  const { keel, ...rest } = extra;
  return {
    id,
    zone: "tasks",
    kind: "task",
    title: id,
    summary: "",
    author: "human-owner",
    owner: null,
    ownerState: "idle",
    status: "active",
    filePath: null,
    supersededBy: null,
    payload: keel === undefined ? {} : { keel },
    createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, clock)).toISOString(),
    updatedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, clock)).toISOString(),
    ...rest,
  };
}

const board = (...items: BoardItem[]) => new Map(items.map((item) => [item.id, item]));
const ids = (nodes: KeelNode[]) => nodes.map((n) => n.id);
const rib = (root: KeelNode, id: string) => root.children.find((n) => n.id === id)!;
const current = (root: KeelNode) => rib(root, "keel:current");
const node = (itemId: string, fields: Partial<KeelNodeMeta> = {}): KeelNodeMeta => ({
  ...defaultKeelNodeFields("task"), itemId, updatedAt: "", ...fields,
});

test("a proper tree becomes milestones, tasks, steps and a side keel", () => {
  const { root } = deriveFromBoard(
    board(
      card("m2", { keel: { kind: "milestone", order: 2, tag: "阶段 2" } }),
      card("m1", { keel: { kind: "milestone", order: 1, tag: "阶段 1" } }),
      card("t1", { keel: { parent: "m1" }, ownerState: "done", status: "resolved" }),
      card("t2", { keel: { parent: "m2", order: 2 }, owner: "codex-member", ownerState: "editing" }),
      card("t3", { keel: { parent: "m2", order: 1 } }),
      card("s1", { keel: { parent: "t2", order: 1 }, ownerState: "done", status: "resolved" }),
      card("s2", { keel: { parent: "t2", order: 2 }, owner: "codex-member", ownerState: "editing" }),
      card("side", { keel: { parent: "m2", lane: "side" } }),
    ),
    { "codex-member": { runId: "r", sliceId: "s2", startedAt: "" } },
  );
  expect(ids(root.children)).toEqual(["m1", "m2"]);
  const [m1, m2] = root.children as [KeelNode, KeelNode];
  expect(m1.tag).toBe("阶段 1");
  expect(m1.state).toBe("done");
  expect(ids(m2.children)).toEqual(["t3", "t2"]);
  const t2 = m2.children[1]!;
  expect(t2.kind).toBe("task");
  expect(t2.children.map((s) => [s.id, s.kind, s.state])).toEqual([
    ["s1", "step", "done"],
    ["s2", "step", "running"],
  ]);
  expect(t2.state).toBe("running");
  expect(m2.branches.map((b) => [b.id, b.lane])).toEqual([["side", "side"]]);
});

test("only resolved is done: submitted and legacy released-as-done cards wait for review", () => {
  const { root } = deriveFromBoard(
    board(
      card("m1", { keel: { kind: "milestone" } }),
      card("approved", { keel: { parent: "m1" }, status: "resolved", ownerState: "done" }),
      card("submitted", { keel: { parent: "m1" }, owner: "claude-member", ownerState: "reviewing" }),
      card("legacy", { keel: { parent: "m1" }, ownerState: "done" }),
    ),
    {},
  );
  const m1 = rib(root, "m1");
  expect(m1.children.map((n) => [n.id, n.state])).toEqual([
    ["approved", "done"],
    ["submitted", "review"],
    ["legacy", "review"],
  ]);
  // A milestone is not done while any of its cards is only waiting for review.
  expect(m1.state).not.toBe("done");
});

test("a member's subtask (keel.kind 'subtask') still hangs under its parent", () => {
  const { root } = deriveFromBoard(
    board(
      card("m1", { keel: { kind: "milestone" } }),
      card("t", { keel: { parent: "m1" } }),
      { ...card("sub"), payload: { needsApproval: true, keel: { parent: "t", kind: "subtask" } } },
    ),
    {},
  );
  const t = rib(root, "m1").children.find((n) => n.id === "t")!;
  expect(ids(t.children)).toEqual(["sub"]);
});

test("cards without a keel hint hang under 当前任务", () => {
  const { root } = deriveFromBoard(board(card("m1", { keel: { kind: "milestone" } }), card("loose"), card("t", { keel: { parent: "m1" } })), {});
  expect(ids(root.children)).toEqual(["m1", "keel:current"]);
  expect(ids(current(root).children)).toEqual(["loose"]);
});

test("a parent that does not exist falls back to 当前任务, even for a milestone", () => {
  const { root } = deriveFromBoard(
    board(card("m1", { keel: { kind: "milestone" } }), card("orphan", { keel: { parent: "item_gone" } }), card("lost", { keel: { kind: "milestone", parent: "item_gone" } })),
    {},
  );
  expect(ids(root.children)).toEqual(["m1", "keel:current"]);
  expect(ids(current(root).children)).toEqual(["orphan", "lost"]);
});

test("a parent cycle is broken: its members land on 当前任务 and their own children follow", () => {
  const { root } = deriveFromBoard(
    board(
      card("a", { keel: { parent: "b" } }),
      card("b", { keel: { parent: "a" } }),
      card("self", { keel: { parent: "self" } }),
      card("leaf", { keel: { parent: "a" } }),
    ),
    {},
  );
  expect(ids(root.children)).toEqual(["keel:current"]);
  expect(ids(current(root).children)).toEqual(["a", "b", "self"]);
  expect(ids(current(root).children[0]!.children)).toEqual(["leaf"]);
});

test("a malformed hint (misspelt lane, bad order, non-object) is ignored and the card lands on 当前任务", () => {
  const { root } = deriveFromBoard(
    board(
      card("m1", { keel: { kind: "milestone" } }),
      card("typo", { keel: { parent: "m1", lane: "sidee" } }),
      card("badorder", { keel: { parent: "m1", order: "3" } }),
      card("weird", { keel: "阶段 5" }),
      card("ok", { keel: { parent: "m1" } }),
    ),
    {},
  );
  expect(ids(rib(root, "m1").children)).toEqual(["ok"]);
  expect(ids(current(root).children)).toEqual(["typo", "badorder", "weird"]);
  expect(current(root).branches).toEqual([]);
});

test("an experiment from a divergence grows where the divergence was raised", () => {
  const divergence = (id: string, experimentTaskId: string, payload: Record<string, unknown> = {}) =>
    card(id, {
      zone: "divergences",
      kind: "divergence",
      status: "resolved",
      payload: { topic: id, options: [], resolution: { action: "override_experiment", decidedBy: "human-owner", note: "", decidedAt: "", experimentTaskId }, ...payload },
    });
  const { root } = deriveFromBoard(
    board(
      card("m1", { keel: { kind: "milestone" } }),
      card("slice", { keel: { parent: "m1" } }),
      card("other", { keel: { parent: "m1" } }),
      divergence("d-keel", "x-keel", { keel: { parent: "slice" } }),
      divergence("d-link", "x-link", { links: { derivedFrom: ["intent", "other"] } }),
      divergence("d-none", "x-none"),
      divergence("d-own", "x-own", { keel: { parent: "slice" } }),
      card("x-keel", { kind: "sovereign_experiment", payload: { links: { derivedFrom: ["d-keel"] } } }),
      card("x-link", { kind: "sovereign_experiment" }),
      card("x-none", { kind: "sovereign_experiment" }),
      card("x-own", { kind: "sovereign_experiment", keel: { parent: "other" } }),
    ),
    {},
  );
  const m1 = rib(root, "m1");
  const slice = m1.children.find((n) => n.id === "slice")!;
  const other = m1.children.find((n) => n.id === "other")!;
  expect(slice.branches.map((b) => [b.id, b.lane])).toEqual([["x-keel", "experiment"]]);
  expect(ids(other.branches)).toEqual(["x-link", "x-own"]);
  expect(current(root).branches.map((b) => [b.id, b.lane])).toEqual([["x-none", "experiment"]]);
  expect(slice.branches[0]!.caption).toContain("d-keel");
});

test("node metadata owns placement even when compatibility hints disagree", () => {
  const nodes = [
    node("a", { spineKind: "milestone", order: 2, tag: "A" }),
    node("b", { spineKind: "milestone", order: 1, tag: "B" }),
    node("task", { parentId: "b", order: 1 }),
    node("branch", { parentId: "task", lane: "side", branchState: "open", mergeIntoId: "b", branchName: "side" }),
  ];
  const items = Object.assign(board(
    card("a"),
    card("b"),
    card("task", { keel: { parent: "a", lane: "experiment" } }),
    card("branch"),
    card("loose", { keel: { kind: "milestone" } }),
  ), { keelNodes: new Map(nodes.map((entry) => [entry.itemId, entry])) });
  const { root } = deriveFromBoard(items, {});
  expect(ids(root.children)).toEqual(["b", "a", "keel:current"]);
  const task = rib(root, "b").children[0]!;
  expect(task.id).toBe("task");
  expect(task.lane).toBe("main");
  expect(ids(task.branches)).toEqual(["branch"]);
  expect(ids(current(root).children)).toEqual(["loose"]);
  expect(items.keelNodes.get("branch")).toMatchObject({ branchName: "side", branchState: "open", mergeIntoId: "b" });
});

test("replay restores the parent, order and lane at the selected event, including before removal", () => {
  const a = node("a", { spineKind: "milestone", order: 1 });
  const b = node("b", { spineKind: "milestone", order: 2 });
  const peer = node("peer", { parentId: "a", order: 2 });
  const before = node("task", { parentId: "a", order: 1 });
  const after = node("task", { parentId: "b", order: 3, lane: "side" });
  const event = (seq: number, kind: LedgerEvent["kind"], refId: string, payload: LedgerEvent["payload"] = {}): LedgerEvent =>
    ({ seq, id: `e${seq}`, at: "", actor: "human-owner", kind, refId, payload });
  const history = [
    event(1, "item.created", "task"),
    event(2, "keel.node.set", "task", { itemId: "task", before: null, after: before, migrated: true }),
    event(3, "keel.node.set", "task", { itemId: "task", before, after }),
    event(4, "keel.node.removed", "task", { itemId: "task", before: after, after: null }),
  ];
  const nodes = new Map([a, b, peer, before].map((entry) => [entry.itemId, entry]));
  const items = Object.assign(board(card("a"), card("b"), card("peer"), card("task", { keel: { parent: "b" } })), {
    keelNodes: applyKeelEvents(nodes, history.slice(2)),
  });
  const at = (seq: number) => {
    const snap = snapshotAt(items, history, seq);
    return deriveFromBoard(snap.items, snap.running).root;
  };
  expect(ids(rib(at(0), "a").children)).toEqual(["peer"]);
  expect(ids(rib(at(1), "a").children)).toEqual(["task", "peer"]);
  expect(ids(rib(at(2), "a").children)).toEqual(["task", "peer"]);
  expect(ids(rib(at(3), "b").branches)).toEqual(["task"]);
  expect(ids(current(at(4)).children)).toEqual(["task"]);
  expect(items.keelNodes.has("task")).toBe(false);
});

test("a legacy route 404 still draws the mock board from compatibility hints", async ({ page }) => {
  await page.goto("/?keel=live&loop=mock&legacy=1");
  await expect(page.getByRole("status")).toHaveText(/实时/);
  await expect(page.getByRole("button", { name: /查看下级任务 网页闭环/ })).toBeVisible();
});
