import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createKernel } from "../src/kernel.ts";

function setup(t: TestContext) {
  const kernel = createKernel({ dbPath: ":memory:" }, {
    autoWake: false,
    mockHandler: async (_, packet) => {
      if (packet.prompt === "fail") throw new Error("unavailable");
      return "done";
    },
  });
  t.after(() => kernel.close());
  kernel.worktree.updateConfig({ enabled: false });
  kernel.db.exec("DELETE FROM agents");
  for (const id of ["author", "reviewer"]) {
    kernel.runtime.registerAgent({ id, name: id, role: "member", adapter: "mock", capabilities: [], status: "idle" });
  }
  kernel.autonomy.updateConfig({ enabled: true, defaultSelfClaim: false });
  const item = kernel.board.createItem({
    zone: "tasks", kind: "task", title: "Check input", summary: "", author: "human-owner",
    payload: { autonomy: { review: "peer", selfClaim: false } },
  });
  kernel.board.claimOwner(item.id, "author", "editing");
  const interrupt = (id: string, purpose: string, agent: string, status = "running", submitted = 0) => {
    kernel.db.prepare(`INSERT INTO runs (id, agent_id, slice_id, purpose, status, started_at, submitted)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(id, agent, item.id, purpose, status, new Date().toISOString(), submitted);
    kernel.db.prepare("UPDATE agents SET status = 'running' WHERE id = ?").run(agent);
  };
  return { kernel, item, interrupt };
}

test("restart releases an interrupted task and records its failure once", (t) => {
  const { kernel, item, interrupt } = setup(t);
  interrupt("work", "task", "author");
  assert.equal(kernel.runtime.recoverInterruptedRuns(), 1);
  assert.equal(kernel.runtime.recoverInterruptedRuns(), 0);
  assert.equal(kernel.board.getItem(item.id)?.owner, null);
  assert.equal(kernel.board.getItem(item.id)?.ownerState, "idle");
  assert.equal(kernel.runtime.getAgent("author")?.status, "idle");
  const finished = kernel.board.listEvents().filter((e) => e.kind === "run.finished");
  assert.equal(finished.length, 1);
  assert.equal(finished[0]?.payload.state, "failed");
  assert.equal(finished[0]?.payload.purpose, "task");
  assert.equal(finished[0]?.refId, item.id);
});

test("restart sends an interrupted review through failure handling and preserves the submission", (t) => {
  const { kernel, item, interrupt } = setup(t);
  kernel.board.submitItem(item.id, "author", "ready", { runId: "work" });
  interrupt("work", "task", "author", "running", 1);
  interrupt("check", "review", "reviewer", "queued");
  kernel.board.appendEvent("secretary", "review.requested", {
    runId: "check", authorId: "author", reviewerId: "reviewer", itemId: item.id,
  }, item.id);
  assert.equal(kernel.runtime.recoverInterruptedRuns(), 2);
  const card = kernel.board.getItem(item.id)!;
  assert.deepEqual(card.payload.failedReviewers, ["reviewer"]);
  assert.equal(card.owner, "author");
  assert.equal(card.ownerState, "reviewing");
  assert.ok(kernel.board.listItems({ zone: "divergences" }).some((d) =>
    d.payload.reason === "peer_review_escalated" && d.payload.refItemId === item.id));
  assert.ok(kernel.board.listEvents().some((e) => e.kind === "run.finished" && e.payload.submitted === true));
});

test("restart continues peer review after an interrupted self-check", async (t) => {
  const { kernel, item, interrupt } = setup(t);
  kernel.board.submitItem(item.id, "author", "ready");
  kernel.board.amendItem({ itemId: item.id, actor: "secretary", payloadPatch: { selfCheck: { runId: "check" } } });
  interrupt("check", "self_check", "author");
  kernel.runtime.recoverInterruptedRuns();
  await kernel.runtime.waitIdle();
  assert.equal(kernel.board.listEvents().filter((e) => e.kind === "review.requested").length, 1);
});

test("a failed member can receive the next task offer while the run remains failed", async (t) => {
  const { kernel, item } = setup(t);
  kernel.db.exec("DELETE FROM agents WHERE id = 'reviewer'");
  const result = await kernel.runtime.invokeAgent("author", "fail");
  assert.equal(kernel.runtime.getRun(result.runId)?.state, "failed");
  kernel.board.releaseOwner(item.id, "author", "idle");
  kernel.autonomy.updateConfig({ defaultSelfClaim: true });
  kernel.board.amendItem({ itemId: item.id, actor: "secretary", payloadPatch: { autonomy: { selfClaim: true } } });
  const offered = kernel.autonomy.triggerSwarmOffers();
  await kernel.runtime.waitIdle();
  assert.equal(offered, 1);
  assert.equal(kernel.runtime.getAgent("author")?.status, "idle");
});

test("a restart that stops midway leaves every interrupted run for the next start", (t) => {
  const { kernel, item, interrupt } = setup(t);
  const second = kernel.board.createItem({
    zone: "tasks", kind: "task", title: "Second", summary: "", author: "human-owner",
    payload: { autonomy: { review: "peer", selfClaim: false } },
  });
  kernel.board.claimOwner(second.id, "reviewer", "editing");
  interrupt("first-run", "task", "author");
  kernel.db.prepare(`INSERT INTO runs (id, agent_id, slice_id, purpose, status, started_at, submitted)
    VALUES ('second-run', 'reviewer', ?, 'task', 'running', ?, 0)`).run(second.id, new Date().toISOString());

  const release = kernel.board.releaseOwner.bind(kernel.board);
  let calls = 0;
  kernel.board.releaseOwner = ((...args: Parameters<typeof release>) => {
    calls += 1;
    if (calls === 2) throw new Error("stopped during recovery");
    return release(...args);
  }) as typeof release;
  assert.throws(() => kernel.runtime.recoverInterruptedRuns(), /stopped during recovery/);
  kernel.board.releaseOwner = release;

  const active = kernel.db.prepare("SELECT COUNT(*) AS n FROM runs WHERE status IN ('queued', 'running')").get() as { n: number };
  assert.equal(active.n, 2);
  assert.equal(kernel.board.getItem(item.id)?.owner, "author");
  assert.equal(kernel.board.listEvents().filter((e) => e.kind === "run.finished").length, 0);

  assert.equal(kernel.runtime.recoverInterruptedRuns(), 2);
  assert.equal(kernel.board.getItem(item.id)?.owner, null);
  assert.equal(kernel.board.getItem(second.id)?.owner, null);
  assert.equal(kernel.board.listEvents().filter((e) => e.kind === "run.finished").length, 2);
});
