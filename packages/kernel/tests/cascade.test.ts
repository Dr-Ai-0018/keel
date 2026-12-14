import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import type { AgentDescriptor } from "@keel/shared";
import { createKernel } from "../src/kernel.ts";

function setup(context: TestContext, options: Parameters<typeof createKernel>[1] = {}) {
  const kernel = createKernel({ dbPath: ":memory:" }, { autoWake: false, ...options });
  context.after(async () => {
    kernel.autonomy.dispose();
    await kernel.runtime.waitIdle();
    kernel.close();
  });
  kernel.db.exec("DELETE FROM agents WHERE role = 'member'");
  const member = (id: string, costTier?: AgentDescriptor["costTier"]) => kernel.runtime.registerAgent({
    id, name: id, costTier, role: "member", adapter: "mock", status: "idle", capabilities: [],
  });
  const task = (payload: Record<string, unknown> = {}) => kernel.board.createItem({
    zone: "tasks", kind: "task", title: "Test task", summary: "Make a change", author: "human-owner", payload,
  });
  return { kernel, member, task };
}

for (const [reason, message] of [
  ["login", "Not logged in. Please run login"], ["key", "Missing API key: private-example"],
  ["command", "spawn worker ENOENT"], ["server", "HTTP 500 Internal Server Error"],
  ["timeout", "Timed out waiting for model response"],
] as const) {
  test(`environment failure (${reason}) pauses the member without escalating the task`, async (context) => {
    const calls: string[] = [];
    const { kernel, member, task } = setup(context, { mockHandler: (agent) => {
      calls.push(agent.id);
      if (agent.id === "first") throw new Error(message);
      return '```keel-result\n{"submit":"ready"}\n```';
    } });
    member("first", 1);
    member("next", 1);
    member("high", 2);
    kernel.autonomy.updateConfig({ enabled: true, claimMode: "cascade", defaultReview: "human" });
    const item = task();
    kernel.runtime.assignItem(item.id, "first");
    await kernel.runtime.waitIdle();
    assert.deepEqual(calls, reason === "timeout" ? ["first", "first", "next"] : ["first", "next"]);
    assert.equal(kernel.runtime.getAgent("first")?.unavailable?.reason, reason);
    assert.ok(!kernel.runtime.taskMembers().some(agent => agent.id === "first"));
    const fresh = kernel.board.getItem(item.id)!;
    assert.equal(fresh.owner, "next");
    assert.equal(fresh.payload.taskFailures, undefined);
    assert.equal(fresh.payload.escalationChain, undefined);
    assert.equal(kernel.board.latestItemEvent(item.id, "task.escalated"), null);
    assert.doesNotMatch(JSON.stringify(kernel.board.listEvents()), /private-example/);
  });
}

test("a lone reviewer waits for login recovery instead of asking for help immediately", async (context) => {
  const { kernel, member, task } = setup(context, { mockHandler: agent => {
    if (agent.id === "peer") throw new Error("Not logged in");
    return '```keel-result\n{"submit":"ready"}\n```';
  } });
  member("author");
  member("peer");
  kernel.autonomy.updateConfig({ enabled: true, claimMode: "cascade", defaultReview: "peer" });
  const item = task();
  kernel.runtime.assignItem(item.id, "author");
  await kernel.runtime.waitIdle();
  assert.equal(kernel.board.latestItemEvent(item.id, "highlight.flagged"), null);
  assert.equal(kernel.board.listItems({ zone: "divergences" }).length, 0);
  const now = Date.now();
  context.mock.method(Date, "now", () => now + 61_000);
  kernel.autonomy.triggerSwarmOffers();
  await kernel.runtime.waitIdle();
  assert.equal(kernel.runtime.listRuns({ agentId: "peer" }).length, 2);
  assert.equal(kernel.board.listItems({ zone: "divergences" }).length, 1);
});

test("queued tasks wait out a member pause without running the broken command", async (context) => {
  let calls = 0;
  const { kernel, member, task } = setup(context, { mockHandler: () => {
    if (++calls === 1) throw new Error("command not found");
    return '```keel-result\n{"submit":"ready"}\n```';
  } });
  member("writer");
  kernel.autonomy.updateConfig({ enabled: true, claimMode: "cascade", defaultReview: "human", maxOpenCardsPerMember: 2 });
  const tasks = [task(), task()];
  for (const item of tasks) kernel.runtime.assignItem(item.id, "writer");
  await kernel.runtime.waitIdle();
  assert.equal(calls, 1);
  const now = Date.now();
  context.mock.method(Date, "now", () => now + 61_000);
  kernel.autonomy.triggerSwarmOffers();
  await kernel.runtime.waitIdle();
  kernel.autonomy.triggerSwarmOffers();
  await kernel.runtime.waitIdle();
  assert.equal(calls, 3);
});

test("only repeated login failures on the same task ask for help", async (context) => {
  const { kernel, member, task } = setup(context, { mockHandler: () => { throw new Error("Authentication required"); } });
  member("first", 1);
  member("second", 2);
  kernel.autonomy.updateConfig({ enabled: true, claimMode: "cascade" });
  const item = task();
  kernel.runtime.assignItem(item.id, "first");
  await kernel.runtime.waitIdle();
  assert.equal(kernel.runtime.listRuns({ itemId: item.id }).length, 2);
  assert.match(String(kernel.board.latestItemEvent(item.id, "task.blocked")?.payload.reason), /终端.*登录/);
  assert.equal(kernel.board.getItem(item.id)?.payload.taskFailures, undefined);
});

test("a ranked busy reviewer yields to an idle teammate in the same tier", async (context) => {
  let finish!: (output: string) => void;
  const gate = new Promise<string>(resolve => { finish = resolve; });
  const { kernel, member } = setup(context, { mockHandler: () => gate });
  for (const id of ["author", "preferred", "free"]) member(id, 1);
  kernel.autonomy.updateConfig({ reviewerCostRank: ["preferred", "free"] });
  kernel.runtime.enqueueRun("preferred", "busy");
  kernel.runtime.enqueueRun("preferred", "waiting");
  try {
    assert.equal(kernel.autonomy.reviews.pickPeerReviewer("author")?.id, "free");
    assert.equal(kernel.autonomy.reviews.pickPeerReviewer("author", "preferred")?.id, "preferred");
  } finally {
    finish("done");
    await kernel.runtime.waitIdle();
  }
});

test("reviews prefer lower cost tiers unless the project specifies a reviewer order", (context) => {
  const { kernel, member } = setup(context);
  member("author");
  member("expensive", 3);
  member("local", 0);
  assert.equal(kernel.runtime.getAgent("author")?.costTier, 2);
  const pick = () => kernel.autonomy.reviews.pickPeerReviewer("author")?.id;
  assert.equal(pick(), "local");
  kernel.autonomy.updateConfig({ reviewerCostRank: ["expensive"] });
  assert.equal(pick(), "expensive");
});

test("all claim modes prefer another adapter, then lower price and lighter load", (context) => {
  const { kernel, member } = setup(context);
  member("author");
  member("same", 0);
  for (const [id, costTier] of [["cheap", 1], ["idle", 1], ["costly", 3]] as const) {
    kernel.runtime.registerAgent({ id, name: id, adapter: "pi-cli", role: "member", costTier, status: "idle", capabilities: [] });
  }
  kernel.db.exec("UPDATE agents SET status = 'running' WHERE id = 'cheap'");
  for (const claimMode of ["race", "bid", "cascade"] as const) {
    kernel.autonomy.updateConfig({ claimMode });
    assert.equal(kernel.autonomy.reviews.pickPeerReviewer("author")?.id, "idle");
    assert.equal(kernel.autonomy.reviews.pickPeerReviewer("author", undefined, new Set(["idle"]))?.id, "cheap");
  }
});

test("reviews exclude every previous author even when selected on the card or for key reviews", async (context) => {
  const { kernel, member, task } = setup(context, { mockHandler: () => "review" });
  member("first", 0);
  member("second", 1);
  member("author", 2);
  member("independent", 3);
  kernel.autonomy.updateConfig({ claimMode: "cascade", keyReviewer: "second" });
  const escalationChain = [{ from: "first", to: "second" }, { from: "second", to: "author" }];
  for (const critical of [false, true]) {
    const item = task({ escalationChain, critical });
    kernel.board.claimOwner(item.id, "author");
    const submitted = kernel.board.submitItem(item.id, "author", "draft").item;
    await kernel.autonomy.reviews.continueToReview(submitted, "author", "draft", critical ? undefined : "first");
    assert.equal(kernel.board.latestItemEvent(item.id, "review.requested")?.payload.reviewerId, "independent");
    await kernel.runtime.waitIdle();
  }
  kernel.db.exec("DELETE FROM agents WHERE id = 'independent'");
  const item = task({ escalationChain });
  kernel.board.claimOwner(item.id, "author");
  const submitted = kernel.board.submitItem(item.id, "author", "draft").item;
  await kernel.autonomy.reviews.continueToReview(submitted, "author", "draft");
  assert.equal(kernel.board.latestItemEvent(item.id, "review.requested"), null);
  assert.ok(kernel.board.latestItemEvent(item.id, "highlight.flagged"));
});

test("a spot check with only former authors available stays open for human review", async (context) => {
  const { kernel, member, task } = setup(context);
  member("author");
  member("former");
  member("reviewer");
  kernel.autonomy.updateConfig({ enabled: true, defaultReview: "peer", reviewSpotCheckRate: 1 });
  const item = task({ escalationChain: [{ from: "former", to: "author" }] });
  kernel.board.claimOwner(item.id, "author");
  kernel.board.submitItem(item.id, "author", "draft");
  const result = await kernel.autonomy.submitPeerReview(item.id, "reviewer", "approve", "ok");
  assert.equal(result.item.ownerState, "reviewing");
  assert.ok(kernel.board.latestItemEvent(item.id, "highlight.flagged"));
  assert.equal(kernel.board.latestItemEvent(item.id, "review.requested"), null);
});

test("a new submission starts a fresh failure window for its author and reviewer", async context => {
  const { kernel, member, task } = setup(context, { mockHandler: () => { throw new Error("Not signed in"); } });
  member("author");
  member("peer");
  kernel.autonomy.updateConfig({ enabled: true, defaultReview: "peer", conflictEscalation: [] });
  const item = task();
  kernel.board.submitItem(item.id, "author", "first");
  const failures = { login: Date.now() };
  kernel.board.amendItem({ itemId: item.id, actor: "tianqing-secretary", payloadPatch: {
    environmentFailures: failures, reviewFailures: failures, reviewStalled: true, reviewWait: true,
  } });
  const next = kernel.board.submitItem(item.id, "author", "second").item;
  assert.ok(!next.payload.environmentFailures);
  assert.ok(!next.payload.reviewFailures);
  assert.ok(!next.payload.reviewStalled);
  assert.ok(!next.payload.reviewWait);
  kernel.autonomy.reviews.resumeReview(next);
  await kernel.runtime.waitIdle();
  assert.equal(kernel.board.getItem(item.id)?.payload.reviewWait, true);
  assert.equal(kernel.board.latestItemEvent(item.id, "review.stalled"), null);
});

test("a failed reviewer does not cause the author to lose the task", async (context) => {
  const { kernel, member, task } = setup(context, { mockHandler: (agent) => {
    if (agent.id === "reviewer") throw new Error("review unavailable");
    return '```keel-result\n{"submit":"draft"}\n```';
  } });
  member("author", 0);
  member("reviewer", 3);
  kernel.autonomy.updateConfig({ enabled: true, claimMode: "cascade", defaultReview: "peer", conflictEscalation: [] });
  const item = task();
  kernel.runtime.assignItem(item.id, "author");
  await kernel.runtime.waitIdle();
  const stalled = kernel.board.getItem(item.id)!;
  assert.equal(stalled.owner, "author");
  assert.equal(stalled.ownerState, "reviewing");
  assert.equal(stalled.payload.reviewStalled, true);
  assert.equal(kernel.board.listItems({ zone: "divergences" }).length, 0);
  const notice = kernel.secretary.listBriefings("open").find(entry => entry.refItemId === item.id && entry.triggerKind === "highlight.flagged");
  assert.match(notice?.summary ?? "", /审核.*暂停/);
  assert.match(notice?.summary ?? "", /review unavailable/);
  assert.equal(kernel.board.latestItemEvent(item.id, "task.escalated"), null);
});

for (const claimMode of ["race", "bid", "cascade"] as const) {
  test(`${claimMode} uses the task timeout on claim and after a rejection`, async (context) => {
    const timeouts: number[] = [];
    const { kernel, member, task } = setup(context, { mockHandler: (_agent, _packet, options) => {
      timeouts.push(options.timeoutMs);
      return '```keel-result\n{"submit":"draft"}\n```';
    } });
    member("author");
    kernel.autonomy.updateConfig({ claimMode });
    const item = task({ timeoutMs: 12345 });
    kernel.autonomy.claimItemForAgent(item.id, "author");
    await kernel.runtime.waitIdle();
    await kernel.autonomy.submitPeerReview(item.id, "reviewer", "changes", "missing tests");
    await kernel.runtime.waitIdle();
    assert.deepEqual(timeouts, [12345, 12345]);
  });
}

test("cascade assigns directly by tier, open tasks and configuration order", async (context) => {
  const { kernel, member, task } = setup(context, { mockHandler: async () => '```keel-result\n{"submit":"done"}\n```' });
  member("expensive", 3);
  member("full", 0);
  member("loaded", 1);
  member("z-first", 1);
  member("a-second", 1);
  for (const owner of ["full", "full", "loaded"]) kernel.board.claimOwner(task().id, owner);
  kernel.runtime.registerAgent({ id: "unavailable", name: "offline", costTier: 0, adapter: "http-worker", role: "member", status: "idle", capabilities: [] });
  kernel.autonomy.updateConfig({ enabled: true, defaultSelfClaim: true, claimMode: "cascade", maxOpenCardsPerMember: 2 });
  const item = task();
  assert.equal(kernel.autonomy.triggerSwarmOffers(), 1);
  assert.equal(kernel.board.getItem(item.id)?.owner, "z-first");
  await kernel.runtime.waitIdle();
  assert.deepEqual(kernel.runtime.listRuns().map((run) => run.purpose), ["task"]);
  assert.ok(!kernel.board.listEvents(0, 100).some((event) => event.kind === "swarm.offered"));
});

test("two rejections transfer the working copy and all feedback, then the last tier can ask for help", async (context) => {
  const attempts: Array<{ id: string; prompt: string; cwd: string }> = [];
  const { kernel, member, task } = setup(context, {
    mockHandler: (agent, packet, options) => {
      attempts.push({ id: agent.id, prompt: packet.prompt, cwd: options.cwd });
      fs.writeFileSync(path.join(options.cwd, "work.txt"), agent.id);
      return '```keel-result\n{"submit":"draft ' + attempts.length + '"}\n```';
    },
  });
  const cwd = kernel.runtime.getWorkspaceDir();
  const git = (...args: string[]) => execFileSync("git", args, { cwd, windowsHide: true });
  git("init", "-q", "-b", "main");
  git("-c", "user.name=Tester", "-c", "user.email=test@example.org", "commit", "--allow-empty", "-qm", "initial");
  member("local", 0);
  member("expert", 3);
  kernel.autonomy.updateConfig({ enabled: true, claimMode: "cascade", defaultSelfClaim: true });
  const item = task();
  kernel.autonomy.triggerSwarmOffers();
  const reject = async (reason: string) => {
    await kernel.runtime.waitIdle();
    return await kernel.autonomy.submitPeerReview(item.id, "reviewer", "changes", reason);
  };
  await reject("missing input check");
  const result = await reject("missing output check");
  await kernel.runtime.waitIdle();
  assert.equal(result.item.owner, "expert");
  assert.equal(result.item.payload.rejectionCount, 0);
  assert.deepEqual(attempts.map((attempt) => attempt.id), ["local", "local", "expert"]);
  assert.notEqual(attempts[0]!.cwd, cwd);
  assert.equal(attempts[2]!.cwd, attempts[0]!.cwd);
  for (const text of ["draft 2", "missing input check", "missing output check"]) assert.ok(attempts[2]!.prompt.includes(text));
  const transfers = kernel.board.listEvents(0, 500).filter((event) => event.kind === "task.escalated");
  assert.equal(transfers.length, 1);
  const transfer = transfers[0]!.payload;
  assert.deepEqual(result.item.payload.escalationChain, [transfer]);
  assert.equal(transfer.from, "local");
  assert.equal(transfer.to, "expert");
  assert.match(String(transfer.reason), /missing output check/);
  assert.ok(Number.isFinite(Date.parse(String(transfer.at))));
  assert.equal((await reject("still incomplete")).divergence, undefined);
  assert.equal((await reject("still broken")).divergence?.payload.reason, "peer_review_escalated");
  assert.equal(kernel.board.listItems({ zone: "divergences" }).length, 1);
});

for (const route of ["rejected submission", "failed run"] as const) {
  test(`a ${route} goes to a person when the higher tier member cannot start`, async (context) => {
    const { kernel, member, task } = setup(context, { mockHandler: () => { throw new Error("broken"); } });
    member("local", 0);
    member("expert", 3);
    kernel.autonomy.updateConfig({ enabled: true, claimMode: "cascade", maxRejectionsBeforeEscalate: 1 });
    const enqueue = kernel.runtime.enqueueRun.bind(kernel.runtime);
    context.mock.method(kernel.runtime, "enqueueRun", (...args: Parameters<typeof enqueue>) => {
      if (args[0] === "expert") throw new Error("expert cannot start");
      return enqueue(...args);
    });
    const item = task();
    kernel.board.claimOwner(item.id, "local");
    if (route === "rejected submission") {
      kernel.board.submitItem(item.id, "local", "draft");
      const result = await kernel.autonomy.submitPeerReview(item.id, "reviewer", "changes", "missing tests");
      assert.equal(result.divergence?.payload.reason, "peer_review_escalated");
      assert.equal(result.item.ownerState, "reviewing");
    } else {
      kernel.runtime.enqueueRun("local", "work", { sliceId: item.id, purpose: "task", requireSubmission: true });
      await kernel.runtime.waitIdle();
      const fresh = kernel.board.getItem(item.id)!;
      assert.equal(fresh.ownerState, "waiting");
      const decision = kernel.board.listItems({ zone: "divergences" })[0];
      assert.equal(decision?.payload.reason, "task_transfer_failed");
      assert.match(decision?.summary ?? "", /expert cannot start/);
    }
    assert.equal(kernel.board.getItem(item.id)?.owner, "expert");
    assert.equal(kernel.board.listItems({ zone: "divergences" }).length, 1);
  });
}

test("failed acceptance checks are not review rejections and do not trigger the cascade hand-off", async (context) => {
  const writers: string[] = [];
  const { kernel, member, task } = setup(context, { mockHandler: (agent) => {
    writers.push(agent.id);
    return '```keel-result\n{"submit":"draft"}\n```';
  } });
  member("local", 0);
  member("expert", 3);
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "keel-check-"));
  context.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  context.mock.method(kernel.worktree, "createScratchWorktree", async () => ({ path: scratch }));
  context.mock.method(kernel.worktree, "removeScratchWorktree", async () => []);
  kernel.autonomy.updateConfig({
    enabled: true, claimMode: "cascade", defaultReview: "peer", preReviewCheck: true, maxRejectionsBeforeEscalate: 1,
  });
  const item = task({ acceptanceCommand: `node -e "process.exit(1)"` });
  kernel.runtime.assignItem(item.id, "local");
  const deadline = Date.now() + 30_000;
  while (!kernel.board.listItems({ zone: "divergences" }).length && Date.now() < deadline) {
    await kernel.runtime.waitIdle();
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  const fresh = kernel.board.getItem(item.id)!;
  assert.deepEqual(writers, ["local", "local", "local"]);
  assert.equal(fresh.owner, "local");
  assert.equal(fresh.ownerState, "reviewing");
  assert.ok(!fresh.payload.rejectionCount);
  assert.equal(kernel.board.latestItemEvent(item.id, "task.escalated"), null);
  const decisions = kernel.board.listItems({ zone: "divergences" });
  assert.equal(decisions.length, 1);
  assert.match(decisions[0]!.summary, /自动验收没通过 3 次，找不到可以接手的成员/);
});

test("a rejection counted before switching to cascade still counts for the same author", async (context) => {
  const { kernel, member, task } = setup(context, { mockHandler: () => "revised" });
  member("local", 0);
  member("expert", 3);
  kernel.autonomy.updateConfig({ claimMode: "race", maxRejectionsBeforeEscalate: 2 });
  const item = task();
  kernel.board.claimOwner(item.id, "local");
  kernel.board.submitItem(item.id, "local", "first");
  await kernel.autonomy.submitPeerReview(item.id, "reviewer", "changes", "missing tests");
  await kernel.runtime.waitIdle();
  kernel.db.prepare("UPDATE board_items SET payload = json_remove(payload, '$.rejectionAuthor') WHERE id = ?").run(item.id);
  kernel.autonomy.updateConfig({ claimMode: "cascade" });
  kernel.board.submitItem(item.id, "local", "second");
  const result = await kernel.autonomy.submitPeerReview(item.id, "reviewer", "changes", "still missing tests");
  assert.equal(result.item.owner, "expert");
  assert.ok(kernel.board.latestItemEvent(item.id, "task.escalated"));
});

test("a member cannot review their own submission", async (context) => {
  const { kernel, member, task } = setup(context);
  member("author");
  const item = task();
  kernel.board.claimOwner(item.id, "author");
  kernel.board.submitItem(item.id, "author", "draft");
  for (const verdict of ["approve", "changes", "escalate"] as const) {
    await assert.rejects(async () => kernel.autonomy.submitPeerReview(item.id, "author", verdict, "looks good"), { statusCode: 403 });
  }
  assert.equal(kernel.board.latestItemEvent(item.id, "review.verdict"), null);
  const sentBack = await kernel.autonomy.submitPeerReview(item.id, "tianqing-secretary", "changes", "check failed");
  assert.equal(sentBack.item.ownerState, "editing");
});

test("failed task runs retry per author and stop for a human only at the highest tier",async (context) => {
  const seen: string[] = [];
  const { kernel, member, task } = setup(context, { mockHandler: (agent) => {
    seen.push(agent.id);
    throw new Error("Timed out");
  } });
  member("local", 0);
  member("middle", 1);
  member("expert", 3);
  kernel.autonomy.updateConfig({ enabled: true, claimMode: "cascade", defaultSelfClaim: true });
  const item = task();
  kernel.autonomy.triggerSwarmOffers();
  await kernel.runtime.waitIdle();
  assert.deepEqual(seen, ["local", "local", "middle", "middle", "expert", "expert"]);
  assert.equal(kernel.board.getItem(item.id)?.ownerState, "waiting");
  assert.deepEqual(kernel.board.listEvents(0, 500).filter((event) => event.kind === "task.blocked").map((event) => event.refId), [item.id]);
});

test("an explicit review escalation or exhausted budget bypasses reassignment", async (context) => {
  const { kernel, member, task } = setup(context, { mockHandler: () => '```keel-result\n{"submit":"draft"}\n```' });
  member("local", 0);
  member("expert", 3);
  kernel.autonomy.updateConfig({ enabled: true, claimMode: "cascade", defaultSelfClaim: true });
  for (const verdict of ["escalate", "changes"] as const) {
    const item = task();
    kernel.autonomy.triggerSwarmOffers();
    await kernel.runtime.waitIdle();
    if (verdict === "changes") kernel.budget.updateLimits({ maxRuns: 2 });
    const result = await kernel.autonomy.submitPeerReview(item.id, "reviewer", verdict, "needs clarification");
    assert.ok(result.divergence);
    assert.equal(result.item.owner, "local");
  }
});

for (const action of ["submit", "cancel"] as const) {
  test(`${action} clears the pending transfer when the author leaves waiting`, async (context) => {
    const { kernel, member, task } = setup(context);
    member("author", 0);
    const item = task();
    kernel.board.claimOwner(item.id, "author", "waiting");
    kernel.board.amendItem({ itemId: item.id, actor: "author", payloadPatch: { pendingEscalation: { from: "author", reason: "failed" } } });
    if (action === "submit") {
      kernel.board.submitItem(item.id, "author", "draft");
    } else {
      const run = kernel.runtime.enqueueRun("author", "continue", { sliceId: item.id });
      kernel.runtime.cancelRun(run.runId);
      await run.done;
    }
    const restored = kernel.board.getItem(item.id)!;
    assert.equal(restored.ownerState, action === "submit" ? "reviewing" : "editing");
    assert.equal(restored.payload.pendingEscalation, null);
  });
}

test("a superseded or manually blocked task no longer waits for a transfer", (context) => {
  const { kernel, task } = setup(context);
  const waiting = () => {
    const item = kernel.board.claimOwner(task().id, "author");
    return kernel.board.waitForTransfer(item, { from: "author", targetTier: 2, since: Date.now(), reason: "failed", hasSubmission: false });
  };
  const replaced = waiting();
  const blocked = waiting();
  kernel.board.supersedeItem(replaced.id, task().id, "human-owner", "replaced");
  kernel.board.flagBlocked(blocked.id, "author", "missing input");
  for (const item of [replaced, blocked]) assert.ok(!kernel.board.getItem(item.id)!.payload.pendingEscalation);
});

test("a stale transfer marker cannot strand a rejected submission in review", async (context) => {
  const { kernel, member, task } = setup(context);
  member("author", 0);
  member("expert", 2);
  kernel.board.claimOwner(task().id, "expert");
  kernel.autonomy.updateConfig({ enabled: true, claimMode: "cascade", maxOpenCardsPerMember: 1, maxRejectionsBeforeEscalate: 1 });
  const item = task();
  kernel.board.claimOwner(item.id, "author");
  kernel.board.submitItem(item.id, "author", "draft");
  kernel.board.amendItem({ itemId: item.id, actor: "author", payloadPatch: { pendingEscalation: { from: "author", reason: "old" } } });
  const result = await kernel.autonomy.submitPeerReview(item.id, "reviewer", "changes", "missing tests");
  assert.equal(result.item.ownerState, "waiting");
  assert.match(JSON.stringify(result.item.payload.pendingEscalation), /missing tests/);
});

test("waiting shows the target tier once and expires without new activity", async (context) => {
  context.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const { kernel, member, task } = setup(context);
  member("author", 0);
  member("expert", 2);
  kernel.board.claimOwner(task().id, "expert");
  assert.equal(kernel.autonomy.getConfig().escalationWaitMs, 1_800_000);
  kernel.autonomy.updateConfig({ enabled: true, claimMode: "cascade", maxOpenCardsPerMember: 1, maxRejectionsBeforeEscalate: 1, escalationWaitMs: 1000 });
  const item = task();
  kernel.board.claimOwner(item.id, "author");
  kernel.board.submitItem(item.id, "author", "draft");
  const result = await kernel.autonomy.submitPeerReview(item.id, "reviewer", "changes", "missing tests");
  const event = kernel.board.latestItemEvent(item.id, "task.escalation_waiting")!;
  assert.equal(event.payload.targetTier, 2);
  assert.deepEqual(result.item.payload.pendingEscalation, event.payload);
  context.mock.timers.tick(500);
  kernel.autonomy.triggerSwarmOffers();
  assert.equal(kernel.board.latestItemEvent(item.id, "task.escalation_waiting")?.seq, event.seq);
  context.mock.timers.tick(499);
  assert.equal(kernel.board.getItem(item.id)?.ownerState, "waiting");
  context.mock.timers.tick(1);
  assert.equal(kernel.board.getItem(item.id)?.payload.pendingEscalation, null);
  assert.equal(kernel.board.getItem(item.id)?.ownerState, "reviewing");
  kernel.autonomy.triggerSwarmOffers();
  const decisions = kernel.board.listItems({ zone: "divergences" });
  assert.equal(decisions.length, 1);
  assert.match(decisions[0]!.summary, /超时/);
  assert.equal(decisions[0]!.payload.refItemId, item.id);
});

test("a timed out failed run can be retried but not accepted as a submission", async (context) => {
  let attempts = 0;
  const { kernel, member, task } = setup(context, { mockHandler: () => {
    if (++attempts === 1) throw new Error("failed");
    return '```keel-result\n{"submit":"draft"}\n```';
  } });
  member("author", 0);
  member("expert", 2);
  kernel.board.claimOwner(task().id, "expert");
  kernel.autonomy.updateConfig({ enabled: true, claimMode: "cascade", maxOpenCardsPerMember: 1, maxRejectionsBeforeEscalate: 1, escalationWaitMs: 0 });
  const item = task();
  kernel.runtime.assignItem(item.id, "author");
  await kernel.runtime.waitIdle();
  kernel.autonomy.triggerSwarmOffers();
  const decision = kernel.board.listItems({ zone: "divergences" })[0]!;
  assert.equal(kernel.secretary.listBriefings("open").length, 1);
  assert.equal(decision.payload.reason, "task_transfer_failed");
  assert.doesNotMatch(JSON.stringify(decision.payload.options), /opt-accept/);
  await kernel.secretary.applySovereignDecision({ divergenceId: decision.id, action: "adopt", chosenOptionId: "retry", note: "" });
  await kernel.runtime.waitIdle();
  assert.equal(attempts, 2);
  assert.equal(kernel.board.getItem(item.id)?.ownerState, "reviewing");
});

test("a busy higher tier takes over when free without another claim invitation", async (context) => {
  const { kernel, member, task } = setup(context, { mockHandler: () => '```keel-result\n{"submit":"draft"}\n```' });
  member("local", 0);
  member("expert", 2);
  kernel.autonomy.updateConfig({ enabled: true, claimMode: "cascade", defaultSelfClaim: true, maxRejectionsBeforeEscalate: 1 });
  const item = task();
  kernel.autonomy.triggerSwarmOffers();
  await kernel.runtime.waitIdle();
  kernel.runtime.enqueueRun("expert", "other work");
  const result = await kernel.autonomy.submitPeerReview(item.id, "reviewer", "changes", "missing tests");
  assert.equal(result.item.ownerState, "waiting");
  assert.equal(result.divergence, undefined);
  await kernel.runtime.waitIdle();
  kernel.autonomy.triggerSwarmOffers();
  await kernel.runtime.waitIdle();
  assert.equal(kernel.board.getItem(item.id)?.owner, "expert");
  assert.equal(kernel.board.getItem(item.id)?.payload.pendingEscalation, null);
});

test("key reviews respect card overrides, exclude authors and use the highest tier as fallback", async (context) => {
  const reviewers: string[] = [];
  const { kernel, member, task } = setup(context, {
    mockHandler: async (agent, packet) => {
      if (agent.id === "author") return '```keel-result\n{"submit":"draft"}\n```';
      reviewers.push(agent.id);
      await kernel.autonomy.submitPeerReview(packet.slice!.id, agent.id, "approve", "ok");
      return "approved";
    },
  });
  member("author", 3);
  member("cheap", 0);
  member("key", 1);
  member("highest", 2);
  kernel.autonomy.updateConfig({ enabled: true, defaultReview: "peer", keyReviewer: "key" });
  const submit = async (payload: Record<string, unknown>) => {
    const item = task(payload);
    kernel.runtime.assignItem(item.id, "author");
    await kernel.runtime.waitIdle();
    assert.equal(kernel.board.getItem(item.id)?.status, "resolved");
  };
  await submit({ critical: true });
  await submit({ critical: true, autonomy: { reviewer: "cheap" } });
  await submit({ escalationChain: [{ from: "cheap", to: "author", at: new Date().toISOString(), reason: "changes" }] });
  kernel.autonomy.updateConfig({ keyReviewer: null });
  await submit({ critical: true });
  kernel.autonomy.updateConfig({ keyReviewer: "author" });
  await submit({ critical: true });
  assert.deepEqual(reviewers, ["key", "cheap", "key", "highest", "highest"]);
  kernel.autonomy.updateConfig({ keyReviewer: "key", reviewSpotCheckRate: 1 });
  await submit({});
  assert.deepEqual(reviewers.slice(5), ["cheap", "key"]);
});
