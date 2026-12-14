import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import type { BoardItem, KeelNodeMeta } from "@keel/shared";
import { createHttpServer } from "../src/api/server.ts";
import { openDatabase } from "../src/infrastructure/sqlite.ts";
import { createKernel } from "../src/kernel.ts";

test("startup imports legacy aliases and repairs bad edges once, even after node removal", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "keel-nodes-"));
  const dbPath = path.join(dir, "keel.sqlite");
  const db = openDatabase(dbPath);
  const at = "2026-01-01T00:00:00.000Z";
  const insert = db.prepare(`INSERT INTO board_items
    (id, zone, kind, title, summary, author, payload, created_at, updated_at)
    VALUES (?, ?, 'task', ?, '', 'legacy', ?, ?, ?)`);
  const legacy = (id: string, payload: Record<string, unknown>, zone = "tasks") =>
    insert.run(id, zone, id, JSON.stringify(payload), at, at);
  legacy("m", { keel: { spineKind: "milestone", tag: "阶段 1" } });
  legacy("child", { keel: { parentId: "m", kind: "subtask", lane: "bad", order: "2" } });
  legacy("broken", { keel: { parentId: "missing", kind: "bad", mergeIntoId: "missing" } });
  legacy("a", { keel: { parent: "b" } });
  legacy("b", { keel: { parentId: "a" } });
  legacy("self", { keel: { parentId: "self" } });
  legacy("descendant", { keel: { parent: "a" } });
  legacy("unstructured", { keel: "invalid" });
  legacy("experiment", {});
  legacy("divergence", { refItemId: "child", resolution: { experimentTaskId: "experiment" } }, "divergences");
  db.close();

  try {
    const kernel = createKernel({ dbPath }, { autoWake: false });
    try {
      const node = (id: string) => kernel.board.getKeelNode(id);
      assert.equal(node("m")?.spineKind, "milestone");
      assert.equal(node("child")?.parentId, "m");
      assert.equal(node("child")?.spineKind, "task");
      assert.equal(node("child")?.lane, "main");
      assert.equal(node("child")?.order, null);
      assert.equal(node("broken")?.parentId, null);
      assert.equal(node("broken")?.spineKind, "task");
      assert.equal(node("broken")?.mergeIntoId, null);
      for (const id of ["a", "b", "self"]) assert.equal(node(id)?.parentId, null);
      assert.equal(node("descendant")?.parentId, "a");
      assert.equal(node("unstructured"), null);
      assert.equal(node("experiment")?.parentId, "child");
      assert.equal(node("experiment")?.lane, "experiment");
      assert.throws(() => kernel.board.claimOwner("m", "member"), /Milestone/);
      assert.throws(() => kernel.board.claimOwner("a", "member"), /child tasks/);
      const events = kernel.board.listEvents();
      assert.equal(events.length, kernel.board.listKeelNodes().length);
      assert.ok(events.every((event) => event.kind === "keel.node.set" && event.payload.migrated === true));
      kernel.board.setKeelNode("child", "human-owner", null);
      // A compatibility payload left behind cannot recreate the removed row on restart.
      kernel.db.prepare("UPDATE board_items SET payload = ? WHERE id = 'child'")
        .run(JSON.stringify({ keel: { parentId: "m" } }));
    } finally {
      kernel.close();
    }
    const reopened = createKernel({ dbPath }, { autoWake: false });
    try {
      assert.equal(reopened.board.getKeelNode("child"), null);
      assert.equal(reopened.board.listEvents().filter((event) => event.payload.migrated === true).length, 8);
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("HTTP creates, patches, replaces and removes authoritative nodes with ordered ledger changes", async () => {
  const kernel = createKernel({ dbPath: ":memory:" });
  const server = createHttpServer(kernel);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const request = (route: string, method = "GET", body?: unknown) =>
    fetch(base + route, {
      method,
      headers: { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const create = (keel?: unknown) => request("/api/board/items", "POST", { title: "card", payload: { keel } });
  const assertError = async (response: Response, code: string) => {
    assert.equal(response.status, 400);
    assert.equal((await response.json() as { code: string }).code, code);
  };
  try {
    await assertError(await create({ kind: "branch" }), "INVALID_KEEL_KIND");
    await assertError(await create({ lane: "branch" }), "INVALID_KEEL_LANE");
    await assertError(await create({ parentId: "missing" }), "KEEL_PARENT_NOT_FOUND");
    assert.deepEqual(kernel.board.listItems(), []);
    assert.deepEqual(kernel.board.listEvents(), []);

    const { item: milestone } = await (await create({ kind: "milestone", tag: "阶段 1" })).json() as { item: BoardItem };
    const { item } = await (await create({ parent: milestone.id, order: 1 })).json() as { item: BoardItem };
    assert.throws(() => kernel.board.claimOwner(milestone.id, "member"), /Milestone/);
    assert.equal(kernel.board.getKeelContext(item).parentTitle, milestone.title);
    const route = `/api/items/${item.id}`;
    await assertError(await request(`/api/items/${milestone.id}/keel`, "PUT", { parentId: item.id }), "KEEL_PARENT_CYCLE");
    await assertError(await request(route, "PATCH", { keel: { parent: item.id }, title: "must roll back" }), "KEEL_PARENT_CYCLE");
    assert.equal(kernel.board.getItem(item.id)?.title, item.title);
    await assertError(await request(route + "/keel", "PUT", { mergeIntoId: "missing" }), "KEEL_MERGE_TARGET_NOT_FOUND");

    const first = kernel.board.getKeelNode(item.id);
    const patch = await request(route, "PATCH", {
      keel: { lane: "side", branchState: "open", branchName: "side quest", mergeIntoId: milestone.id },
    });
    assert.equal(patch.status, 200);
    const patched = kernel.board.getKeelNode(item.id);
    assert.equal(patched?.parentId, milestone.id);
    assert.equal(patched?.order, 1);
    assert.equal(patched?.branchState, "open");
    assert.equal(patched?.branchName, "side quest");
    assert.equal(patched?.mergeIntoId, milestone.id);
    const put = await request(route + "/keel", "PUT", { spineKind: "task", lane: "experiment" });
    assert.equal(put.status, 200);
    const { node } = await put.json() as { node: KeelNodeMeta };
    assert.equal(node.parentId, null);
    assert.equal(node.branchState, null);
    assert.equal(node.mergeIntoId, null);
    assert.equal(node.order, null);
    const read = await request("/api/keel");
    assert.equal(read.status, 200);
    assert.deepEqual((await read.json() as { nodes: KeelNodeMeta[] }).nodes.find((entry) => entry.itemId === item.id), node);
    assert.equal((await request(route + "/keel", "PUT", { spineKind: "task", lane: "experiment" })).status, 200);
    assert.equal((await request(route + "/keel", "DELETE")).status, 200);
    assert.equal((await request(route + "/keel", "DELETE")).status, 200);
    assert.equal(kernel.board.getKeelNode(item.id), null);
    assert.ok(kernel.board.getItem(item.id));

    const events = kernel.board.listEvents().filter((event) => event.refId === item.id);
    assert.deepEqual(events.map((event) => event.kind), [
      "item.created", "keel.node.set", "item.amended", "keel.node.set", "keel.node.set", "keel.node.removed",
    ]);
    assert.deepEqual(events[1]?.payload, { itemId: item.id, before: null, after: first });
    assert.deepEqual(events[3]?.payload, { itemId: item.id, before: first, after: patched });
    assert.deepEqual(events[4]?.payload, { itemId: item.id, before: patched, after: node });
    assert.deepEqual(events[5]?.payload, { itemId: item.id, before: node, after: null });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    kernel.close();
  }
});

test("subtasks and sovereign experiments store their origin and keep leaf claims enforced", async () => {
  const kernel = createKernel({ dbPath: ":memory:" });
  const { board, secretary } = kernel;
  try {
    const source = board.createItem({ zone: "tasks", kind: "task", title: "Origin", summary: "", author: "human-owner" });
    const subtask = board.createSubtask(source.id, "member", "Subtask");
    assert.equal(board.getKeelNode(subtask.id)?.parentId, source.id);
    assert.throws(() => board.claimOwner(source.id, "member"), /child tasks/);
    assert.throws(() => board.claimOwner(subtask.id, "member"), /requires human approval/);
    board.approveSubtask(subtask.id);
    assert.equal(board.claimOwner(subtask.id, "member").owner, "member");
    const divergence = board.openDivergence("member", "Choice", "", [
      { id: "a", label: "A", rationale: "A", proposedBy: "member" },
      { id: "b", label: "B", rationale: "B", proposedBy: "other" },
    ]);
    board.amendItem({ itemId: divergence.id, actor: "member", payloadPatch: { refItemId: source.id } });
    const decision = await secretary.applySovereignDecision({ divergenceId: divergence.id, action: "override_experiment", note: "" });
    const experiment = decision.experimentTask!;
    assert.equal(board.getKeelNode(experiment.id)?.parentId, source.id);
    assert.equal(board.getKeelNode(experiment.id)?.lane, "experiment");
    assert.equal(board.getKeelContext(experiment).parentTitle, source.title);
    assert.deepEqual(board.getKeelContext(experiment).siblingTitles, [subtask.title]);
    assert.equal(board.claimOwner(experiment.id, "other").owner, "other");
  } finally {
    kernel.close();
  }
});
