import assert from "node:assert/strict";
import { test } from "node:test";
import { sortTasks } from "../common.mjs";
import { calculateMetrics, divisionIndex } from "../metrics.mjs";

const task = (key, dependsOn = [], keel = { tag: "storage" }) =>
  ({ key, dependsOn, acceptance: "node --test checks/task.check.mjs", payload: { keel } });

test("orders tasks by prerequisites and Dragon Spine parents", () => {
  assert.deepEqual(sortTasks([
    task("report", ["storage"]), task("storage", [], { parent: "milestone" }), task("milestone"),
  ]).map(({ key }) => key), ["milestone", "storage", "report"]);
  assert.throws(() => sortTasks([task("report", ["unknown"])]), /unknown/);
  assert.throws(() => sortTasks([task("a", ["b"]), task("b", ["a"])]), /循环/);
  assert.throws(() => sortTasks([task("a"), task("a")]), /重复/);
});

test("division index compares adjacent same-category claims with shuffled member labels", () => {
  const result = divisionIndex([
    { agentId: "a", category: "storage" }, { agentId: "a", category: "storage" },
    { agentId: "b", category: "report" }, { agentId: "a", category: "report" },
    { agentId: "b", category: null }, { agentId: "a", category: "report" },
  ]);
  assert.deepEqual(result, { sameMemberPairs: 1, sameCategoryPairs: 2, observed: 0.5, randomExpected: 0.6 });
  assert.equal(divisionIndex([{ agentId: "a", category: "storage" }]).observed, null);
});

test("aggregates event and run usage once and counts reviews, overlaps and explicit mail attribution", () => {
  const task1 = task("record");
  const task2 = task("storage", ["record"]);
  const events = [];
  function event(kind, actor, refId, payload = {}) {
    events.push({ seq: events.length + 1, kind, actor, refId, payload });
  }
  event("owner.claimed", "a", "t1");
  event("worktree.created", "secretary", "t1");
  event("run.started", "a", "t1", { runId: "r1" });
  event("run.finished", "a", "t1", { runId: "r1", usage: { outputTokens: 5 } });
  event("item.reviewed", "human-owner", "t1", { verdict: "changes" });
  event("worktree.merged", "secretary", "t1", { filesChanged: ["src/f.js"], causedByMailSeqs: [] });
  event("mail.sent", "a", "t2", { from: "a", to: "b" });
  const mailSeq = events.at(-1).seq;
  event("owner.claimed", "b", "t2", { self: true });
  event("claim.contested", "a", "t2");
  event("worktree.merged", "secretary", "t2", { filesChanged: ["src/f.js", "src/f.js"], causedByMailSeqs: [mailSeq] });
  event("item.created", "b", "child", { zone: "tasks" });
  event("keel.node.set", "b", "child", { before: null, after: { parentId: "t2" } });
  event("divergence.opened", "a", "d1");
  event("divergence.resolved", "b", "d1");
  event("divergence.opened", "a", "d2");
  event("divergence.resolved", "human-owner", "d2");
  event("sovereign.decided", "human-owner", "d2");
  const input = {
    metadata: { agentIds: ["a", "b"], itemIds: { record: "t1", storage: "t2" },
      startedAt: "2026-12-10T00:00:00.000Z", finishedAt: "2026-12-10T00:01:00.000Z" },
    tasks: [task1, task2], events,
    runs: [{ runId: "r1", state: "finished", usage: { inputTokens: 10, cachedInputTokens: 4,
      cacheCreationTokens: 2, inputTokensIncludesCache: false, outputTokens: 4, totalCostUsd: 0.25 } }],
    board: [{ id: "t1", zone: "tasks", status: "resolved" }],
    actions: [{ kind: "assign" }], acceptance: [{ key: "record", passed: true }, { key: "storage", passed: false }],
  };
  const result = calculateMetrics(input);
  assert.equal(result.completedSeedCards, 1);
  assert.equal(result.durationMs, 60_000);
  assert.equal(result.tokens, 21);
  assert.equal(result.costUsd, 0.25);
  assert.equal(result.reworkCount, 1);
  assert.equal(result.userInterventions, 3);
  assert.equal(result.acceptancePassed, false);
  assert.equal(result.claimContested, 1);
  assert.equal(result.worktreeConflicts, 0);
  assert.equal(result.crossMemberFileEdits, 1);
  assert.equal(result.spontaneousSubtasks, 1);
  assert.equal(result.spontaneousMail, 1);
  assert.deepEqual(result.effectiveMail, { changed: 1, total: 1, rate: 1 });
  assert.deepEqual(result.memberResolvedDivergences, { resolved: 1, total: 2, rate: 0.5 });

  const legacy = calculateMetrics({
    ...input,
    events: events.filter(({ kind, actor }) => ["run.started", "mail.sent"].includes(kind)
      || (kind.startsWith("divergence.") && actor !== "b")),
    runs: [],
  });
  for (const field of ["tokens", "costUsd", "claimContested", "worktreeConflicts", "crossMemberFileEdits"]) {
    assert.equal(legacy[field], null, field);
  }
  assert.equal(legacy.effectiveMail.rate, null);
  assert.equal(legacy.memberResolvedDivergences.rate, null);
});
