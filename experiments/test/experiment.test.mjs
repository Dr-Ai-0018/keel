import assert from "node:assert/strict";
import { access } from "node:fs/promises";
import { test } from "node:test";
import { readJson, sortTasks } from "../common.mjs";
import { calculateMetrics, divisionIndex, formatReport } from "../metrics.mjs";
import { mergeConflictFeedback, recoverMergeConflicts } from "../merge-conflicts.mjs";
import { dispatchReadyTasks, optionsFromArgs, supervise } from "../run.mjs";
import { diagnostic, submissionKind } from "../smoke.mjs";
import { failureReminder, recoverSubmissions, submissionReminder, trackUnsubmitted } from "../submissions.mjs";

const task = (key, dependsOn = [], keel = { tag: "storage" }) =>
  ({ key, dependsOn, acceptance: "node --test checks/task.check.mjs", payload: { keel } });

test("a second rejection escalated for a decision does not request another revision", () => {
  const result = calculateMetrics({
    metadata: { agentIds: ["a"], itemIds: {} }, tasks: [], runs: [], board: [], actions: [], acceptance: [],
    events: [
      { kind: "item.amended", refId: "t", payload: { reason: "peer-review:changes" } },
      { kind: "item.reviewed", refId: "t", payload: { verdict: "changes" } },
      { kind: "item.amended", refId: "t", payload: { reason: "peer-review:rejection-threshold" } },
      { kind: "item.reviewed", refId: "t", payload: { verdict: "changes", escalated: true } },
      { kind: "item.reviewed", refId: "t", payload: { verdict: "approve" } },
    ],
  });
  assert.equal(result.rejectionCount, 2);
  assert.equal(result.reworkCount, 1);
});

test("orders tasks by prerequisites and Dragon Spine parents", () => {
  assert.deepEqual(sortTasks([
    task("report", ["storage"]), task("storage", [], { parent: "milestone" }), task("milestone"),
  ]).map(({ key }) => key), ["milestone", "storage", "report"]);
  assert.throws(() => sortTasks([task("report", ["unknown"])]), /unknown/);
  assert.throws(() => sortTasks([task("a", ["b"]), task("b", ["a"])]), /循环/);
  assert.throws(() => sortTasks([task("a"), task("a")]), /重复/);
});

test("a single C0 poll assigns to every idle member once and advances rotation", async () => {
  const agentIds = ["a", "b", "c", "d"];
  const calls = [];
  const assign = async ({ key }, agentId, source) => calls.push([key, agentId, source]);
  const cursor = await dispatchReadyTasks({ tasks: [task("one"), task("two"), task("three")],
    agentIds, idle: new Set(["b", "c"]), cursor: 0, assign });
  await dispatchReadyTasks({ tasks: [task("three")], agentIds, idle: new Set(agentIds), cursor, assign });
  assert.deepEqual(calls, [
    ["one", "b", "round-robin"], ["two", "c", "round-robin"], ["three", "d", "round-robin"],
  ]);
});

test("C1 defers a card without an idle candidate and continues to the next card", async () => {
  const calls = [];
  const recommended = [];
  await dispatchReadyTasks({ tasks: [task("wait"), task("next"), task("last")],
    agentIds: ["a", "b", "c"], idle: new Set(["b", "c"]), cursor: 0,
    recommend: async ({ key }) => {
      recommended.push(key);
      const ids = key === "wait" ? ["a"] : ["a", "c", "b"];
      return { source: "llm", candidates: ids.map((agentId) => ({ agentId })) };
    },
    assign: async ({ key }, agentId, source) => calls.push([key, agentId, source]),
  });
  assert.deepEqual(recommended, ["wait", "next", "last"]);
  assert.deepEqual(calls, [["next", "c", "llm"], ["last", "b", "llm"]]);
});

test("an unsubmitted task retries the same member, then transfers to an idle member", async () => {
  const recovery = { offset: 0, missed: new Map(), pending: new Map() };
  const actions = [];
  const events = [];
  const item = { id: "card", status: "active", ownerState: "editing", owner: "a" };
  const assignments = [];
  function finish(runId, actor = "a", purpose = "task") {
    events.push({ kind: "run.finished", actor, refId: item.id,
      payload: { runId, purpose, state: "unsubmitted", submitted: false } });
    trackUnsubmitted(events, recovery, actions);
  }
  function recover(idle, activeItems = new Set()) {
    return recoverSubmissions({ recovery, byId: new Map([[item.id, item]]), activeItems, idle: new Set(idle),
      assign: async ({ id }, agentId, source, feedback) => assignments.push({ id, agentId, source, feedback }),
    });
  }
  finish("original");
  await recover(["b"]);
  await recover(["a", "b"], new Set([item.id]));
  assert.equal(assignments.length, 0);
  await recover(["b", "a"]);
  assert.deepEqual(assignments[0], { id: "card", agentId: "a", source: "retry", feedback: submissionReminder });
  finish("review", "b", "review");
  finish("retry");
  await recover(["a"]);
  assert.equal(assignments.length, 1);
  await recover(["a", "b"]);
  await recover(["a", "b"]);
  assert.equal(assignments.length, 2);
  assert.deepEqual({ ...assignments[1], feedback: undefined }, { id: "card", agentId: "b", source: "transfer", feedback: undefined });
  assert.deepEqual(actions.map(({ runId, attempt }) => [runId, attempt]), [["original", 1], ["retry", 2]]);
});

test("a task run that fails before submitting (e.g. network drop) is retried like an unsubmitted one", async () => {
  const recovery = { offset: 0, missed: new Map(), pending: new Map() };
  const actions = [];
  const item = { id: "card", status: "active", ownerState: "editing", owner: "a" };
  const events = [
    { kind: "run.finished", actor: "a", refId: item.id, payload: { runId: "net", purpose: "task", state: "failed", ok: false } },
    { kind: "run.finished", actor: "b", refId: "other", payload: { runId: "ok", purpose: "task", state: "failed", submitted: true } },
  ];
  trackUnsubmitted(events, recovery, actions);
  const assignments = [];
  await recoverSubmissions({ recovery, byId: new Map([[item.id, item]]), activeItems: new Set(), idle: new Set(["a"]),
    assign: async ({ id }, agentId, source, feedback) => assignments.push({ id, agentId, source, feedback }) });
  assert.deepEqual(assignments, [{ id: "card", agentId: "a", source: "retry", feedback: failureReminder }]);
  assert.deepEqual(actions.map(({ kind, runId }) => [kind, runId]), [["failed", "net"]]);
});

test("human-led conditions and escalated C2 conflicts reassign and close only after a kernel merge", async () => {
  const card = { id: "card", status: "active", owner: "original", ownerState: "waiting" };
  const conflict = { id: "d1", zone: "divergences", status: "active", payload: {
    reason: "worktree_merge_conflict", refItemId: card.id, options: [{ id: "opt-manual" }, { id: "opt-rework" }],
  } };
  const byId = new Map([[card.id, card], [conflict.id, conflict]]);
  const events = [
    { kind: "worktree.conflict", refId: card.id, seq: 2, payload: { targetBranch: "main" } },
    { kind: "divergence.opened", refId: conflict.id, seq: 4 },
  ];
  for (const [condition, escalationPath] of [
    ["C2", undefined], ["C2", "none"], ["C3", undefined], ["C3", "human"],
    ["C0", undefined], ["C1", undefined], ["C2", "human"],
  ]) {
    conflict.payload.escalationPath = escalationPath;
    conflict.status = "active";
    const actions = [];
    const calls = [];
    const recover = (idle, ledger = events) => recoverMergeConflicts({
      condition, byId, events: ledger, actions, idle: new Set(idle),
      assign: async (item, agentId, feedback) => {
        calls.push(["assign", item.id, agentId]);
        assert.ok(feedback.startsWith(mergeConflictFeedback));
        assert.match(feedback, /本地 main.*keel submit/);
        return "redo";
      },
      decide: async (divergence, item) => calls.push(["decide", divergence.id, item.id]),
    });
    await recover(["other"]);
    assert.deepEqual(calls, []);
    await recover(["original"]);
    if ((condition === "C2" && escalationPath !== "human") || condition === "C3") {
      assert.deepEqual(calls, []);
      continue;
    }
    assert.deepEqual(actions, [{ kind: "assign", source: "merge-conflict", itemId: card.id,
      agentId: "original", runId: "redo", divergenceId: conflict.id, conflictSeq: 2 }]);
    await recover(["original"]);
    card.status = "resolved";
    await recover(["original"], [...events, { kind: "worktree.merged", refId: card.id, seq: 1 }]);
    assert.deepEqual(calls, [["assign", card.id, "original"]]);
    // Autonomous C2 closes on merge before the simulated human's final decision.
    if (condition === "C2") conflict.status = "resolved";
    await recover(["original"], [...events, { kind: "worktree.merged", refId: card.id, seq: 7 }]);
    assert.deepEqual(calls, [["assign", card.id, "original"], ["decide", conflict.id, card.id]]);
    await recover(["original"], [...events,
      { kind: "worktree.merged", refId: card.id, seq: 7 },
      { kind: "sovereign.decided", refId: conflict.id, payload: { chosenOptionId: "opt-rework" }, seq: 8 },
    ]);
    assert.equal(calls.length, 2);
    card.status = "active";
  }
});

test("escalated C2 can recover an editing card using its latest holder, without borrowing a busy member", async () => {
  const card = { id: "card", status: "active", owner: null, ownerState: "editing" };
  const conflict = { id: "d1", zone: "divergences", status: "active", payload: {
    reason: "worktree_merge_conflict", refItemId: card.id, escalationPath: "human", options: [{ id: "opt-rework" }],
  } };
  const calls = [];
  const actions = [];
  const recover = (idle) => recoverMergeConflicts({
    condition: "C2", byId: new Map([[card.id, card], [conflict.id, conflict]]), actions, idle: new Set(idle),
    events: [
      { kind: "owner.claimed", refId: card.id, actor: "earlier", seq: 1 },
      { kind: "owner.claimed", refId: card.id, actor: "latest", seq: 2, payload: { owner: "latest" } },
      { kind: "worktree.conflict", refId: card.id, seq: 3, payload: { targetBranch: "main" } },
      { kind: "divergence.opened", refId: conflict.id, seq: 4 },
    ],
    assign: async (item, agentId) => { calls.push(agentId); return "retry"; },
    decide: async () => assert.fail("must not decide before merge"),
  });
  await recover(["earlier"]);
  assert.deepEqual(calls, []);
  await recover(["latest"]);
  assert.deepEqual(calls, ["latest"]);
  assert.equal(actions[0].source, "merge-conflict");
});

test("mock conflict blocking is restricted to autonomous dry runs", () => {
  const args = ["--project", "ledgerlite", "--condition", "C2", "--rep", "1",
    "--budget-usd", "1", "--timeout-min", "5", "--mock-block-conflicts"];
  assert.throws(() => optionsFromArgs(args));
  assert.equal(optionsFromArgs([...args, "--dry-run"]).mockBlockConflicts, true);
  assert.equal(optionsFromArgs([...args.map((arg) => arg === "C2" ? "C3" : arg), "--dry-run"]).mockBlockConflicts, true);
  assert.throws(() => optionsFromArgs([...args.map((arg) => arg === "C2" ? "C0" : arg), "--dry-run"]));
});

test("EXP-2 protocol: C4 (bid + secretary) requires protocol 2; protocol defaults to 1", () => {
  const args = ["--project", "ledgerlite", "--rep", "1", "--budget-usd", "1", "--timeout-min", "5"];
  assert.equal(optionsFromArgs([...args, "--condition", "C3"]).protocol, 1);
  assert.equal(optionsFromArgs([...args, "--condition", "C3", "--protocol", "2"]).protocol, 2);
  assert.throws(() => optionsFromArgs([...args, "--condition", "C4"]));
  assert.equal(optionsFromArgs([...args, "--condition", "C4", "--protocol", "2"]).condition, "C4");
  assert.throws(() => optionsFromArgs([...args, "--condition", "C3", "--protocol", "3"]));
});

test("only C0 accepts a single agent as a solo baseline", () => {
  const args = ["--project", "ledgerlite-hard", "--rep", "1", "--budget-usd", "1", "--timeout-min", "5", "--agents", "pi-member"];
  assert.deepEqual(optionsFromArgs([...args, "--condition", "C0"]).agentIds, ["pi-member"]);
  assert.throws(() => optionsFromArgs([...args, "--condition", "C3"]));
});

test("C2 supervision routes an unsubmitted conflict through human recovery and waits for the final decision", async () => {
  const card = { id: "card", zone: "tasks", status: "active", owner: "a", ownerState: "editing",
    payload: { exp: { key: "card" }, autonomy: { selfClaim: true } } };
  const conflict = { id: "d", zone: "divergences", status: "active", payload: {
    reason: "worktree_merge_conflict", refItemId: card.id, escalationPath: "human", options: [{ id: "opt-rework" }],
  } };
  const ledger = [];
  const emit = (kind, refId, payload, actor = "a") => ledger.push({ seq: ledger.length + 1, kind, refId, payload, actor });
  emit("worktree.conflict", card.id, { targetBranch: "main" });
  emit("divergence.opened", conflict.id, {});
  emit("run.finished", card.id, { runId: "failed", purpose: "task", state: "unsubmitted", submitted: false });
  const actions = [];
  const events = [];
  const tasks = [{ key: "card", dependsOn: [] }];
  const metadata = { condition: "C2", agentIds: ["a"], itemIds: { card: card.id }, stallMs: 1_000, budgetUsd: 0 };
  const api = async (method, route, body) => {
    if (route.startsWith("/api/events?")) {
      const after = Number(new URL(route, "http://localhost").searchParams.get("afterSeq"));
      return { events: ledger.filter(({ seq }) => seq > after) };
    }
    if (method === "GET" && route === "/api/budget") return {};
    if (method === "GET" && route === "/api/board") return { items: [card, conflict] };
    if (method === "POST" && route === "/api/items/card/assign") {
      assert.ok(body.prompt.startsWith(mergeConflictFeedback), "generic unsubmitted recovery must not take this card");
      card.status = "resolved";
      conflict.status = "resolved";
      emit("worktree.merged", card.id, { filesChanged: [] });
      emit("divergence.resolved", conflict.id, { resolutionPath: "member_self" });
      return { runId: "retry" };
    }
    if (method === "POST" && route === "/api/sovereign/decide") {
      assert.equal(body.chosenOptionId, "opt-rework");
      emit("divergence.resolved", conflict.id, { resolutionPath: "human" }, "human-owner");
      emit("sovereign.decided", conflict.id, body, "human-owner");
      return {};
    }
    assert.fail(`unexpected API call: ${method} ${route}`);
  };
  const result = await supervise({ api, tasks, metadata, events, actions, log: async () => {},
    recovery: { offset: 0, missed: new Map(), pending: new Map() }, deadline: Date.now() + 5_000 });
  assert.equal(result, "resolved");
  const metrics = calculateMetrics({ metadata, tasks, events, actions, runs: [], board: [card, conflict], acceptance: [] });
  assert.equal(metrics.mergeConflictRetries, 1);
  assert.equal(metrics.mergeConflictRecovered, 1);
  assert.equal(metrics.userInterventions, 2);
  assert.deepEqual(metrics.memberResolvedDivergences, { resolved: 0, total: 1, rate: 0 });
});

test("human resolution paths and escalated member closures do not count as member self resolution", () => {
  const input = { metadata: { agentIds: ["a"], itemIds: {} }, tasks: [], runs: [], board: [], actions: [], acceptance: [] };
  const opened = { kind: "divergence.opened", actor: "a", refId: "d", payload: {} };
  const resolved = { kind: "divergence.resolved", actor: "a", refId: "d",
    payload: { decidedBy: "a", resolutionPath: "member_self" } };
  const metrics = (events) => calculateMetrics({ ...input, events }).memberResolvedDivergences;
  assert.deepEqual(metrics([opened, resolved]), { resolved: 1, total: 1, rate: 1 });
  assert.deepEqual(metrics([opened, { ...resolved, payload: { decidedBy: "a", resolutionPath: "human" } }]),
    { resolved: 0, total: 1, rate: 0 });
  assert.deepEqual(metrics([opened,
    { kind: "item.amended", refId: "d", payload: { reason: "conflict:escalated_to_human" } }, resolved,
  ]), { resolved: 0, total: 1, rate: 0 });
  assert.deepEqual(metrics([opened, resolved,
    { kind: "divergence.resolved", actor: "human-owner", refId: "d", payload: { resolutionPath: "human" } },
    { kind: "sovereign.decided", actor: "human-owner", refId: "d", payload: { chosenOptionId: "opt-rework" } },
  ]), { resolved: 0, total: 1, rate: 0 });
});

test("C3 blocked conflicts report zero member self resolutions once conflict handling is observed", () => {
  const input = { metadata: { condition: "C3", rep: 1, agentIds: ["a"], itemIds: {} },
    tasks: [], runs: [], board: [], actions: [], acceptance: [] };
  const opened = ["d1", "d2"].map((refId) => ({ kind: "divergence.opened", refId, payload: {} }));
  for (const reason of ["conflict:auto_wake_owner", "conflict:no_escalation", "conflict:escalated_to_human"]) {
    const metrics = calculateMetrics({ ...input, events: [...opened, opened[0],
      { kind: "item.amended", refId: "d1", payload: { reason } },
    ] });
    assert.deepEqual(metrics.memberResolvedDivergences, { resolved: 0, total: 2, rate: 0 }, reason);
    assert.match(formatReport([metrics]), /\| 0\.0% \|/);
  }
  const metrics = calculateMetrics({ ...input, events: [...opened,
    { kind: "divergence.resolved", actor: "tianqing-secretary", refId: "d1", payload: {} },
  ] });
  assert.deepEqual(metrics.memberResolvedDivergences, { resolved: 0, total: 2, rate: 0 });
});

test("legacy ledgers without conflict handling or resolution events retain null member self resolutions", () => {
  const metrics = calculateMetrics({ metadata: { agentIds: ["a"], itemIds: {} },
    tasks: [], runs: [], board: [], actions: [], acceptance: [], events: [
      { kind: "divergence.opened", refId: "d1", payload: {} },
      { kind: "divergence.opened", refId: "d2", payload: {} },
      { kind: "worktree.conflict", refId: "card", payload: {} },
      { kind: "item.amended", refId: "d1", payload: { reason: "peer-review:escalate" } },
    ] });
  assert.deepEqual(metrics.memberResolvedDivergences, { resolved: null, total: 2, rate: null });
  assert.match(formatReport([metrics]), /\| 内核未提供 \|/);
});

test("LedgerLite exposes six opening cards, a chain and independent conflict tasks", async () => {
  const project = new URL("../projects/ledgerlite/", import.meta.url);
  const tasks = sortTasks(await readJson(new URL("tasks.json", project)));
  const byKey = new Map(tasks.map((entry) => [entry.key, entry]));
  function depth(key) {
    const { dependsOn } = byKey.get(key);
    return dependsOn.length ? 1 + Math.max(...dependsOn.map(depth)) : 1;
  }
  assert.equal(tasks.length, 20);
  const types = Map.groupBy(tasks, ({ type }) => type);
  assert.deepEqual(Object.fromEntries([...types].map(([type, cards]) => [type, cards.length])),
    { storage: 3, cli: 3, reporting: 5, docs: 5, format: 4 });
  assert.equal(tasks.filter(({ key }) => depth(key) === 1).length, 6);
  assert.ok(depth("docs") >= 6);
  const guides = tasks.filter(({ key }) => key.startsWith("guide-"));
  assert.equal(guides.length, 3);
  for (const guide of guides) {
    assert.deepEqual(guide.dependsOn, ["help", "cli"]);
    assert.match(guide.body, /usage\.txt/);
  }
  await Promise.all(tasks.map((entry) => access(new URL(entry.acceptance.split(" ").at(-1), project))));
});

test("division index counts all same-type pairs and skips cards without a type", () => {
  const { sameTypePairs, sameMemberPairs, observed } = divisionIndex([
    { agentId: "a", type: "storage" }, { agentId: "b", type: "reporting" },
    { agentId: "b", type: "storage" }, { agentId: "a", type: "reporting" },
    { agentId: "a", type: "storage" }, { agentId: "x" }, { agentId: "a", type: "reporting" },
  ]);
  assert.deepEqual({ sameTypePairs, sameMemberPairs, observed }, { sameTypePairs: 6, sameMemberPairs: 2, observed: 1 / 3 });
  assert.deepEqual(divisionIndex([{ agentId: "a", type: "storage" }, { agentId: "a", type: "reporting" }]),
    { sameMemberPairs: 0, sameTypePairs: 0, observed: null, randomExpected: null });
});

test("division baseline is reproducible and preserves each member's assignment count", () => {
  const claims = [
    { agentId: "a", type: "storage" }, { agentId: "b", type: "reporting" },
    { agentId: "a", type: "storage" }, { agentId: "a", type: "reporting" },
    { agentId: "a", type: "storage" }, { agentId: "b", type: "cli" }, { agentId: "b", type: "reporting" },
    { agentId: "x" },
  ];
  const { randomExpected } = divisionIndex(claims);
  const exactExpectation = (4 * 3 + 3 * 2) / (7 * 6);
  assert.ok(Math.abs(randomExpected - exactExpectation) < 0.02);
  assert.equal(divisionIndex(claims).randomExpected, randomExpected);
  assert.equal(divisionIndex([...claims].reverse()).randomExpected, randomExpected);
});

test("smoke distinguishes callback from result fallback without reporting raw errors", () => {
  const run = { runId: "run_ab", resultBlock: { submit: "ok" } };
  const events = [{ kind: "item.submitted", payload: { runId: run.runId } }];
  assert.equal(submissionKind(run, events, new Set([run.runId])), "keel 回调");
  assert.equal(submissionKind(run, events, new Set()), "keel-result 兜底");
  assert.equal(submissionKind(run, [], new Set()), "未写回");
  assert.equal(diagnostic("401 denied, arbitrary sensitive text"), "认证/权限失败");
  assert.equal(diagnostic("arbitrary sensitive text"), "运行失败，未安全识别错误类别");
});

test("aggregates event and run usage once and counts reviews, overlaps and explicit mail attribution", () => {
  const task1 = { ...task("record"), type: "storage" };
  const task2 = { ...task("storage", ["record"], { tag: "different-dragon-spine-tag" }), type: "storage" };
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
  event("owner.claimed", "a", "t2");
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
  assert.deepEqual(result.divisionIndex, { sameMemberPairs: 0, sameTypePairs: 1, observed: 0, randomExpected: 0 });
  assert.equal(result.spontaneousSubtasks, 1);
  assert.equal(result.spontaneousMail, 1);
  assert.deepEqual(result.effectiveMail, { changed: 1, total: 1, rate: 1 });
  assert.deepEqual(result.memberResolvedDivergences, { resolved: 1, total: 2, rate: 0.5 });

  const conflictResult = calculateMetrics({
    ...input,
    actions: [
      ...input.actions,
      { kind: "assign", source: "merge-conflict", divergenceId: "merged" },
      { kind: "assign", source: "merge-conflict", divergenceId: "still-open" },
    ],
    events: [...events, { kind: "sovereign.decided", actor: "human-owner", refId: "merged",
      payload: { chosenOptionId: "opt-rework" } }],
  });
  assert.equal(conflictResult.mergeConflictRetries, 2);
  assert.equal(conflictResult.mergeConflictRecovered, 1);
  assert.equal(conflictResult.userInterventions, result.userInterventions + 3);

  const modelResult = calculateMetrics({
    ...input,
    metadata: { ...input.metadata, condition: "C0", rep: 1, agentIds: ["codex-member"],
      modelConfigs: { "codex-member": { model: "gpt-6.2-sol", source: "CLI 参数" } } },
  });
  const report = formatReport([modelResult]);
  assert.ok(report.indexOf("**模型警告**") < report.indexOf("| 轮次 | 结果"));
  assert.match(report, /\| codex-member \| GPT 6.1-sol \| gpt-6.2-sol（CLI 参数） \|/);

  const legacy = calculateMetrics({
    ...input,
    events: events.filter(({ kind }) => ["run.started", "mail.sent", "divergence.opened"].includes(kind)),
    runs: [],
  });
  for (const field of ["tokens", "costUsd", "claimContested", "worktreeConflicts", "crossMemberFileEdits"]) {
    assert.equal(legacy[field], null, field);
  }
  assert.equal(legacy.effectiveMail.rate, null);
  assert.equal(legacy.memberResolvedDivergences.rate, null);
});
