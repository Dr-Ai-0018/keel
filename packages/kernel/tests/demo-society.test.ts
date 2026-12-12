import assert from "node:assert/strict";
import test from "node:test";
import { readItemLinks, type RunReads } from "@keel/shared";
import { createKernel } from "../src/kernel.ts";
import { createDemoKernel, createDemoSociety, seedDemoBoard } from "../src/demo.ts";

test("run.started records what the context packet read from the shared background", async () => {
  const kernel = createKernel({ dbPath: ":memory:" });
  try {
    const intent = kernel.board.setIntent("human-owner", "构想", "验证读脉冲");
    const task = kernel.board.createItem({
      zone: "tasks",
      kind: "task",
      title: "任务",
      summary: "",
      author: "human-owner",
      payload: { links: { derivedFrom: [intent.id] } },
    });
    assert.deepEqual(readItemLinks(task), { derivedFrom: [intent.id] });

    kernel.runtime.registerAgent({ id: "m", name: "M", adapter: "mock", role: "member", capabilities: [], status: "idle" });
    await kernel.runtime.invokeAgent("m", "go", { sliceId: task.id });

    const started = kernel.board.listEvents(0, 100).find((event) => event.kind === "run.started");
    const reads = started?.payload.reads as RunReads | undefined;
    assert.equal(reads?.intentId, intent.id);
    assert.equal(reads?.sliceId, task.id);
    assert.deepEqual(reads?.divergenceIds, []);
  } finally {
    kernel.close();
  }
});

test("highlight briefings can be acknowledged, divergence briefings cannot", () => {
  const kernel = createKernel({ dbPath: ":memory:" });
  try {
    const task = kernel.board.createItem({ zone: "tasks", kind: "task", title: "t", summary: "", author: "a" });
    kernel.board.flagHighlight(task.id, "a", "看这里");
    const highlight = kernel.secretary.listBriefings("open")[0]!;
    kernel.secretary.acknowledgeBriefing(highlight.id);
    assert.equal(kernel.secretary.listBriefings("open").length, 0);
    assert.ok(kernel.board.listEvents(0, 100).some((event) => event.kind === "briefing.handled"));

    kernel.board.openDivergence("a", "议题", "", [
      { id: "1", proposedBy: "a", label: "A", rationale: "" },
      { id: "2", proposedBy: "b", label: "B", rationale: "" },
    ]);
    const divergenceBriefing = kernel.secretary.listBriefings("open")[0]!;
    assert.throws(() => kernel.secretary.acknowledgeBriefing(divergenceBriefing.id), /sovereign decision/);
  } finally {
    kernel.close();
  }
});

test("demo society produces claims, artifacts, mail and eventually a divergence briefing", async () => {
  const kernel = createDemoKernel({ simulateThinking: false });
  try {
    seedDemoBoard(kernel);
    let seed = 7;
    const random = () => {
      seed = (seed * 16807) % 2147483647;
      return seed / 2147483647;
    };
    const society = createDemoSociety(kernel, random);
    for (let i = 0; i < 30; i += 1) {
      await society.step();
    }
    await kernel.dispatcher.waitIdle();

    const kinds = new Set(kernel.board.listEvents(0, 500).map((event) => event.kind));
    for (const kind of ["owner.claimed", "run.started", "item.created", "divergence.opened", "briefing.created"]) {
      assert.ok(kinds.has(kind as never), `expected ${kind} in demo ledger`);
    }
    assert.equal(kernel.config.demo, true);
    assert.equal(kernel.config.dbPath, ":memory:");
    assert.ok(kernel.runtime.listAgents().every((agent) => agent.adapter === "mock"));
  } finally {
    kernel.close();
  }
});
