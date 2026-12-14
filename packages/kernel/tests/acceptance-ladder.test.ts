import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import type { AcceptanceLadder, BoardItem, ContextPacket, RunEffort } from "@keel/shared";
import { createKernel } from "../src/kernel.ts";

type Handler = (agentId: string, packet: ContextPacket) => string | Promise<string>;

const submit = '```keel-result\n{"submit":"draft"}\n```';

function setup(context: TestContext, members: string[], handler: Handler = () => submit) {
  const runs: Array<{ agent: string; effort: RunEffort | undefined; prompt: string }> = [];
  const kernel = createKernel({ dbPath: ":memory:" }, {
    autoWake: false,
    mockHandler: (agent, packet, options) => {
      runs.push({ agent: agent.id, effort: options.effort, prompt: packet.prompt });
      return handler(agent.id, packet);
    },
  });
  context.after(async () => {
    kernel.autonomy.dispose();
    await kernel.runtime.waitIdle();
    kernel.close();
  });
  kernel.db.exec("DELETE FROM agents WHERE role = 'member'");
  for (const id of members) {
    kernel.runtime.registerAgent({ id, name: id, role: "member", adapter: "mock", status: "idle", capabilities: [] });
  }
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "keel-ladder-"));
  context.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  context.mock.method(kernel.worktree, "createScratchWorktree", async () => ({ path: scratch }));
  context.mock.method(kernel.worktree, "removeScratchWorktree", async () => []);
  kernel.autonomy.updateConfig({ enabled: true, defaultReview: "peer", preReviewCheck: true });
  const task = (acceptanceCommand = `node -e "process.exit(1)"`) => kernel.board.createItem({
    zone: "tasks", kind: "task", title: "Fix totals", summary: "Make totals add up", author: "human-owner",
    payload: { acceptanceCommand },
  });
  const until = async (done: () => boolean) => {
    const deadline = Date.now() + 30_000;
    while (!done() && Date.now() < deadline) {
      await kernel.runtime.waitIdle();
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(done(), "condition not reached in time");
  };
  const decisions = () => kernel.board.listItems({ zone: "divergences" });
  const ladder = (item: BoardItem) => kernel.board.getItem(item.id)!.payload.acceptanceLadder as AcceptanceLadder | null | undefined;
  return { kernel, runs, task, until, decisions, ladder };
}

test("failed acceptance checks retry at high then max depth, hand over to Codex, then stop for a person", async (context) => {
  const { kernel, runs, task, until, decisions, ladder } = setup(context, ["local", "codex-member", "claude-member"]);
  const item = task();
  kernel.runtime.assignItem(item.id, "local");
  await until(() => decisions().length > 0);

  assert.deepEqual(runs.map((run) => [run.agent, run.effort]), [
    ["local", undefined], ["local", "high"], ["local", "max"], ["codex-member", undefined],
  ]);
  const handover = runs[3]!.prompt;
  assert.match(handover, /failed the acceptance check 3 times/);
  assert.match(handover, /1\. local \(usual depth\): node -e "process\.exit\(1\)" 退出码 1/);
  assert.match(handover, /2\. local \(depth high\)/);
  assert.match(handover, /3\. local \(depth max\)/);

  const fresh = kernel.board.getItem(item.id)!;
  assert.equal(fresh.owner, "codex-member");
  assert.equal(fresh.ownerState, "reviewing");
  assert.equal(kernel.board.latestItemEvent(item.id, "task.escalated")?.payload.to, "codex-member");
  const state = ladder(item)!;
  assert.equal(state.author, "local");
  assert.equal(state.failures, 4);
  assert.equal(state.current, "codex-member");
  assert.equal(state.handedTo, "codex-member");
  assert.equal(state.next, "human");
  assert.deepEqual(state.attempts.map((attempt) => [attempt.by, attempt.effort]), [
    ["local", null], ["local", "high"], ["local", "max"], ["codex-member", null],
  ]);
  const [decision] = decisions();
  assert.equal(decisions().length, 1);
  assert.equal(decision!.payload.reason, "peer_review_escalated");
  assert.match(decision!.summary, /接手的 codex-member 提交后自动验收仍没通过，一共 4 次/);
  assert.match(decision!.summary, /第 1 次：local（平时的深度）/);
  assert.match(decision!.summary, /第 3 次：local（深度 max）/);
  assert.match(decision!.summary, /第 4 次：codex-member（平时的深度）/);
  assert.equal(kernel.board.latestItemEvent(item.id, "review.requested"), null);
});

test("when the author is Codex the task goes to Claude, and an unknown fallback id is skipped", async (context) => {
  const { kernel, runs, task, until, decisions } = setup(context, ["codex-member", "claude-member"]);
  kernel.autonomy.updateConfig({ acceptanceFallbackAgents: ["missing-member", "codex-member", "claude-member"] });
  const item = task();
  kernel.runtime.assignItem(item.id, "codex-member");
  await until(() => decisions().length > 0);
  assert.deepEqual(runs.map((run) => run.agent), ["codex-member", "codex-member", "codex-member", "claude-member"]);
  assert.equal(kernel.board.latestItemEvent(item.id, "task.escalated")?.payload.to, "claude-member");
});

test("with no fallback member the third failure goes to a person", async (context) => {
  const { kernel, runs, task, until, decisions, ladder } = setup(context, ["local", "expert"]);
  const item = task();
  kernel.runtime.assignItem(item.id, "local");
  await until(() => decisions().length > 0);
  assert.deepEqual(runs.map((run) => [run.agent, run.effort]), [["local", undefined], ["local", "high"], ["local", "max"]]);
  assert.match(decisions()[0]!.summary, /自动验收没通过 3 次，找不到可以接手的成员/);
  assert.equal(ladder(item)?.next, "human");
  assert.equal(kernel.board.getItem(item.id)?.owner, "local");
});

test("a passing check clears the ladder and continues to review", async (context) => {
  const marker = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "keel-ladder-pass-")), "fixed");
  context.after(() => fs.rmSync(path.dirname(marker), { recursive: true, force: true }));
  let kernelRef: ReturnType<typeof createKernel> | null = null;
  const { kernel, runs, task, until, ladder } = setup(context, ["local", "reviewer"], async (agentId, packet) => {
    if (agentId === "reviewer") {
      await kernelRef!.autonomy.submitPeerReview(packet.slice!.id, agentId, "approve", "ok");
      return "approved";
    }
    if (runs.filter((run) => run.agent === "local").length === 2) fs.writeFileSync(marker, "ok");
    return submit;
  });
  kernelRef = kernel;
  const item = task(`node -e "process.exit(require('fs').existsSync('${marker.replaceAll("\\", "/")}') ? 0 : 1)"`);
  kernel.runtime.assignItem(item.id, "local");
  await until(() => kernel.board.getItem(item.id)?.status === "resolved");
  assert.deepEqual(runs.map((run) => [run.agent, run.effort]), [["local", undefined], ["local", "high"], ["reviewer", undefined]]);
  assert.equal(ladder(item), null);
});

test("with the budget used up a failed check goes straight to a person", async (context) => {
  const { kernel, runs, task, until, decisions } = setup(context, ["local", "codex-member"]);
  const item = task();
  // The budget runs out while the check is running, after the submission was accepted for checking.
  context.mock.method(kernel.budget, "isExhausted", () => kernel.board.latestItemEvent(item.id, "review.check") !== null);
  kernel.runtime.assignItem(item.id, "local");
  await until(() => decisions().length > 0);
  assert.deepEqual(runs.map((run) => run.agent), ["local"]);
  assert.match(decisions()[0]!.summary, /自动验收没通过 1 次，预算已用完，不再加码/);
});

test("a deeper retry that waits for budget keeps its depth when the budget comes back", async (context) => {
  const { kernel, runs, task, until } = setup(context, ["local", "reviewer"], () => "still working");
  const item = task();
  kernel.board.claimOwner(item.id, "local", "editing");
  kernel.board.submitItem(item.id, "local", "draft");
  const reviewed = kernel.board.reviewItem(item.id, "changes", "check failed", "tianqing-secretary", { check: true });
  let exhausted = true;
  context.mock.method(kernel.budget, "isExhausted", () => exhausted);
  const runId = kernel.autonomy.reviews.rerunAfterChanges(
    reviewed.item, reviewed.previousOwner, "check failed", { reviewerId: "tianqing-secretary" }, "max");
  assert.equal(runId, undefined);
  assert.equal(kernel.board.getItem(item.id)?.ownerState, "waiting");

  exhausted = false;
  kernel.autonomy.reviews.resumeBudgetRevisions();
  await until(() => runs.length === 1);
  assert.deepEqual(runs.map((run) => [run.agent, run.effort]), [["local", "max"]]);
  assert.match(runs[0]!.prompt, /check failed/);
  assert.equal(kernel.board.getItem(item.id)?.payload.budgetWait, undefined);
});

test("a fallback member that cannot start leaves the decision to a person", async (context) => {
  const { kernel, task, until, decisions, ladder } = setup(context, ["local", "codex-member"]);
  const enqueue = kernel.runtime.enqueueRun.bind(kernel.runtime);
  context.mock.method(kernel.runtime, "enqueueRun", (...args: Parameters<typeof enqueue>) => {
    if (args[0] === "codex-member") throw new Error("codex cannot start");
    return enqueue(...args);
  });
  const item = task();
  kernel.runtime.assignItem(item.id, "local");
  await until(() => decisions().length > 0);
  const [decision] = decisions();
  assert.equal(decision!.payload.reason, "task_transfer_failed");
  assert.match(decision!.summary, /codex cannot start/);
  assert.match(decision!.summary, /第 3 次：local（深度 max）/);
  const fresh = kernel.board.getItem(item.id)!;
  assert.equal(fresh.owner, "codex-member");
  assert.equal(fresh.ownerState, "waiting");
  assert.equal(ladder(item)?.next, "human");
});

test("a check that fails because of the machine goes to a person without a deeper retry", async (context) => {
  const { kernel, runs, task, until, decisions, ladder } = setup(context, ["local", "codex-member"]);
  const item = task(`node -e "console.log('Error: writing C:/deep/node_modules/.state/x.published'); console.log('系统找不到指定的路径。 (os error 3)'); process.exit(1)"`);
  kernel.runtime.assignItem(item.id, "local");
  await until(() => decisions().length > 0);
  assert.deepEqual(runs.map((run) => run.agent), ["local"]);
  assert.match(decisions()[0]!.summary, /运行环境的问题（路径太长或目录不存在）/);
  assert.match(decisions()[0]!.summary, /os error 3/);
  assert.equal(ladder(item)?.next, "human");
  assert.equal(kernel.board.getItem(item.id)?.owner, "local");
});
