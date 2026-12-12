import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { readKeelPayload, type BoardItem } from "@keel/shared";
import { createKernel } from "../src/kernel.ts";
import { createHttpServer } from "../src/api/server.ts";
import { createDemoKernel, createDemoSociety, seedDemoBoard } from "../src/demo.ts";

test("readKeelPayload keeps valid hints and reports malformed ones", () => {
  assert.deepEqual(readKeelPayload({ payload: {} }), { keel: {}, present: false, invalid: [] });
  assert.deepEqual(readKeelPayload({ payload: { keel: "阶段 5" } }), { keel: {}, present: true, invalid: ["keel"] });
  assert.deepEqual(
    readKeelPayload({ payload: { keel: { kind: "milestone", parent: "item_a", order: 2, lane: "side", tag: "阶段 5", extra: 1 } } }),
    { keel: { kind: "milestone", parent: "item_a", order: 2, lane: "side", tag: "阶段 5" }, present: true, invalid: [] },
  );
  assert.deepEqual(readKeelPayload({ payload: { keel: { lane: "sidee", order: "3", parent: "" } } }), {
    keel: {},
    present: true,
    invalid: ["parent", "order", "lane"],
  });
});

test("valid payload.keel is returned verbatim through /api/board, including after an unrelated amend", async () => {
  const kernel = createKernel({ dbPath: ":memory:" });
  const server = createHttpServer(kernel);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${port}`;
  try {
    const keel = { kind: "milestone", order: 5, tag: "阶段 5", lane: "main", extra: "preserved" };
    const res = await fetch(`${base}/api/board/items`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ zone: "tasks", kind: "milestone", title: "画布", summary: "", payload: { keel } }),
    });
    const { item } = (await res.json()) as { item: BoardItem };
    assert.deepEqual(item.payload.keel, keel);

    kernel.board.amendItem({ itemId: item.id, actor: "a", summary: "改", payloadPatch: { note: "x" } });
    const board = (await fetch(`${base}/api/board?zone=tasks`).then((r) => r.json())) as { items: BoardItem[] };
    assert.deepEqual(board.items.find((i) => i.id === item.id)?.payload.keel, keel);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    kernel.close();
  }
});

test("demo seed draws a structured keel and the society only claims leaf slices", async () => {
  const kernel = createDemoKernel({ simulateThinking: false });
  try {
    seedDemoBoard(kernel);
    const tasks = () => kernel.board.listItems({ zone: "tasks" });
    const hintOf = (item: BoardItem) => kernel.board.getKeelNode(item.id);
    const milestones = tasks().filter((item) => hintOf(item)?.spineKind === "milestone");
    assert.equal(milestones.filter((m) => m.status === "resolved").length, 3);
    const open = milestones.filter((m) => m.status === "active");
    assert.equal(open.length, 1);

    const ids = new Set(tasks().map((item) => item.id));
    for (const item of tasks()) {
      const parent = hintOf(item)?.parentId;
      if (parent) assert.ok(ids.has(parent), `${item.title} points at a real parent`);
    }
    const underCurrent = tasks().filter((item) => hintOf(item)?.parentId === open[0]!.id);
    assert.ok(underCurrent.some((item) => hintOf(item)?.lane === "side"), "one side quest under the current milestone");
    const withSteps = underCurrent.filter((task) => tasks().some((other) => hintOf(other)?.parentId === task.id));
    assert.equal(withSteps.length, 1);

    let seed = 11;
    const random = () => {
      seed = (seed * 16807) % 2147483647;
      return seed / 2147483647;
    };
    const society = createDemoSociety(kernel, random);
    for (let i = 0; i < 40; i += 1) await society.step();
    await kernel.dispatcher.waitIdle();

    const structural = new Set([...milestones.map((m) => m.id), ...withSteps.map((t) => t.id)]);
    const claimed = kernel.board.listEvents(0, 1000).filter((event) => event.kind === "owner.claimed");
    assert.ok(claimed.length > 0);
    for (const event of claimed) assert.ok(!structural.has(event.refId ?? ""), "milestones and parent tasks are never claimed");

    for (const item of tasks()) {
      if (!ids.has(item.id) && item.kind === "task") assert.equal(hintOf(item)?.parentId, open[0]!.id, `${item.title} joins the current milestone`);
    }
  } finally {
    kernel.close();
  }
});
