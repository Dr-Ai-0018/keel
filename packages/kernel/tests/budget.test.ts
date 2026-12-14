import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createKernel } from "../src/kernel.ts";
import { createHttpServer } from "../src/api/server.ts";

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

async function request(kernel: ReturnType<typeof setup>, path: string, body: Record<string, unknown>) {
  const server = createHttpServer(kernel);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const response = await fetch(`http://127.0.0.1:${address.port}/api/${path}`, {
      method: path === "budget" ? "PATCH" : "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    assert.equal(response.status, 200);
    await response.json();
  } finally {
    server.close();
  }
}

test("budget cancellation frees a queued task and its owner's capacity", async context => {
  const { runtime, board, finish, autonomy } = setup(context);
  const item = board.createItem({ zone: "tasks", kind: "task", title: "Queued", summary: "", author: "human-owner" });
  runtime.enqueueRun("first", "pending");
  const queued = runtime.assignItem(item.id, "first");
  finish();
  await runtime.waitIdle();
  assert.equal(runtime.getRun(queued.runId)?.state, "cancelled");
  assert.equal(board.getItem(item.id)?.owner, null);
  assert.equal(board.getItem(item.id)?.ownerState, "idle");
  assert.equal(runtime.listAgents().find(agent => agent.id === "first")?.queueLength, 0);
  autonomy.updateConfig({ defaultSelfClaim: true });
  assert.deepEqual(autonomy.listSelfClaimableItems().map(task => task.id), [item.id]);
});

test("a returned task waits for budget and resumes once with the original feedback", async context => {
  const kernel = setup(context);
  const { board, autonomy, budget, runtime, started } = kernel;
  autonomy.updateConfig({ enabled: true, claimMode: "race", maxRejectionsBeforeEscalate: 3 });
  budget.updateLimits({ maxRuns: 0 });
  const item = board.createItem({ zone: "tasks", kind: "task", title: "Revise", summary: "", author: "human-owner" });
  board.claimOwner(item.id, "first");
  board.submitItem(item.id, "first", "ready");
  const result = await autonomy.submitPeerReview(item.id, "next", "changes", "add retry handling");
  assert.equal(result.item.ownerState, "waiting");
  assert.ok(board.getItem(item.id)?.payload.budgetWait);
  assert.match(String(board.latestItemEvent(item.id, "highlight.flagged")?.payload.note), /预算/);
  assert.deepEqual(started, []);
  await request(kernel, "budget", { maxRuns: 2 });
  await context.waitFor(() => assert.equal(started.length, 1), { timeout: 1500 });
  await runtime.waitIdle();
  autonomy.triggerSwarmOffers();
  assert.equal(started.length, 1);
  assert.match(started[0]!, /add retry handling/);
  assert.equal(runtime.listRuns()[0]?.agentId, "first");
  assert.equal(board.getItem(item.id)?.ownerState, "editing");
  assert.ok(!board.getItem(item.id)?.payload.budgetWait);
});

test("a human request resumes only the assigned revision when automatic dispatch is off", async context => {
  const kernel = setup(context);
  const { board, runtime, budget, started } = kernel;
  budget.updateLimits({ maxRuns: 0 });
  for (const title of ["Revise", "Released"]) {
    const item = board.createItem({ zone: "tasks", kind: "task", title, summary: "", author: "human-owner" });
    board.claimOwner(item.id, "first");
    board.submitItem(item.id, "first", "ready");
    await request(kernel, `items/${item.id}/review`, { verdict: "changes", comment: "fix the typo" });
    assert.equal(board.getItem(item.id)?.ownerState, "waiting");
    if (title === "Released") board.releaseOwner(item.id, "human-owner", "idle");
  }
  await request(kernel, "budget", { maxRuns: 2 });
  await runtime.waitIdle();
  assert.equal(started.length, 1);
  assert.match(started[0]!, /Revise.*[\s\S]*fix the typo/);
});

test("resetting a spent budget wakes an otherwise idle dispatcher", async context => {
  const kernel = setup(context);
  const { board, autonomy, runtime, started } = kernel;
  await runtime.enqueueRun("first", "spent").done;
  autonomy.updateConfig({ enabled: true, claimMode: "cascade", defaultSelfClaim: true });
  const item = board.createItem({ zone: "tasks", kind: "task", title: "Available", summary: "", author: "human-owner" });
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(started.length, 1);
  await request(kernel, "budget", { reset: true });
  await context.waitFor(() => assert.equal(started.length, 2), { timeout: 1500 });
  assert.ok(board.getItem(item.id)?.owner);
});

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
