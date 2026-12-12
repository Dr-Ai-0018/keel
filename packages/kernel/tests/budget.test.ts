import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createKernel } from "../src/kernel.ts";

function setup(context: TestContext) {
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const started: string[] = [];
  const kernel = createKernel({ dbPath: ":memory:" }, { autoWake: false, mockHandler: async (_, packet, options) => {
    started.push(packet.prompt);
    if (packet.prompt === "stream") {
      options.onUsage?.({ totalCostUsd: 0.7 });
      await pending;
    }
    if (packet.prompt === "submit") return { output: '```keel-result\n{"submit":"ready"}\n```', usage: { totalCostUsd: 0.75 } };
    if (packet.prompt === "pending") await pending;
    return { output: "done", usage: { totalCostUsd: 0.75, inputTokens: 70, outputTokens: 5 } };
  } });
  context.after(async () => {
    finish();
    await kernel.runtime.waitIdle();
    kernel.close();
  });
  kernel.db.exec("DELETE FROM agents");
  for (const id of ["first", "next"]) {
    kernel.runtime.registerAgent({ id, name: id, role: "member", adapter: "mock", capabilities: [], status: "idle" });
  }
  kernel.budget.updateLimits({ maxCostUsd: 1, estimatedRunCostUsd: 0.5 });
  return { ...kernel, finish, started };
}

test("higher live usage replaces the estimate and is settled only once", async context => {
  const { runtime, budget, finish } = setup(context);
  const pending = runtime.enqueueRun("first", "stream");
  await new Promise(resolve => setImmediate(resolve));
  assert.throws(() => runtime.enqueueRun("next", "extra"), { code: "BUDGET_EXHAUSTED" });
  assert.equal(budget.getSnapshot().reservedCostUsd, 0.7);
  finish();
  await pending.done;
  assert.equal(budget.getUsed().costUsd, 0.75);
  assert.equal(budget.getSnapshot().reservedCostUsd, 0);
});

test("a submission reported with the final cost cannot start an unaffordable review", async context => {
  const { runtime, board, autonomy, started } = setup(context);
  autonomy.updateConfig({ enabled: true, defaultReview: "peer", reviewerCostRank: ["next"] });
  const item = board.createItem({ zone: "tasks", kind: "task", title: "Budget", summary: "", author: "human-owner" });
  runtime.assignItem(item.id, "first", { prompt: "submit" });
  await runtime.waitIdle();
  assert.deepEqual(started, ["submit"]);
  assert.equal(runtime.listRuns().length, 1);
  assert.equal(board.getItem(item.id)?.ownerState, "reviewing");
});

test("queued and running costs reserve space before another member starts", async context => {
  const { runtime, budget } = setup(context);
  runtime.enqueueRun("first", "pending");
  runtime.enqueueRun("first", "queued");
  assert.throws(() => runtime.enqueueRun("next", "extra"), { code: "BUDGET_EXHAUSTED" });
  assert.equal(budget.getSnapshot().reservedCostUsd, 1);
  assert.equal(budget.getUsed().costUsd, 0);
  await assert.rejects(runtime.invokeDirectForSecretary(runtime.getAgent("next")!, "recommend", 500), { code: "BUDGET_EXHAUSTED" });
});

test("a late charge prevents an already queued run from starting", async context => {
  const { runtime, budget, finish, started } = setup(context);
  runtime.enqueueRun("first", "pending");
  const queued = runtime.enqueueRun("first", "queued");
  finish();
  await runtime.waitIdle();
  assert.deepEqual(started, ["pending"]);
  assert.equal(runtime.getRun(queued.runId)?.state, "cancelled");
  assert.match(runtime.getRun(queued.runId)?.error ?? "", /budget/i);
  assert.equal(budget.getUsed().costUsd, 0.75);
  assert.throws(() => runtime.enqueueRun("next", "extra"), { code: "BUDGET_EXHAUSTED" });
});

test("cancellation and reset retain the reservation until final usage arrives", async context => {
  const { runtime, budget, finish, board } = setup(context);
  const pending = runtime.enqueueRun("first", "pending");
  await new Promise(resolve => setImmediate(resolve));
  runtime.cancelRun(pending.runId);
  budget.updateLimits({ reset: true, maxCostUsd: 0.9 });
  assert.throws(() => runtime.enqueueRun("next", "extra"), { code: "BUDGET_EXHAUSTED" });
  finish();
  await pending.done;
  assert.equal(budget.getUsed().costUsd, 0.75);
  assert.equal(budget.getSnapshot().reservedCostUsd, 0);
  assert.equal(board.listEvents().filter(event => event.kind === "run.finished" && event.payload.runId === pending.runId).length, 1);
});

test("recommendations consume budget and invalid estimates cannot disable the limit", async context => {
  const { runtime, budget } = setup(context);
  await runtime.invokeDirectForSecretary(runtime.getAgent("first")!, "recommend", 500);
  assert.equal(budget.getUsed().costUsd, 0.75);
  assert.throws(() => budget.updateLimits({ estimatedRunCostUsd: -1 }));
  assert.throws(() => runtime.enqueueRun("next", "extra"), { code: "BUDGET_EXHAUSTED" });
});
