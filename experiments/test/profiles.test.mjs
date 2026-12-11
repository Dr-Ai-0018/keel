import assert from "node:assert/strict";
import test from "node:test";
import { aggregateProfiles, formatProfiles, profileRun } from "../profiles.mjs";

const metadata = { condition: "C2", rep: 1, agentIds: ["a", "b"], itemIds: { one: "i1", two: "i2" } };
const tasks = [{ key: "one", type: "storage" }, { key: "two", type: "docs" }];
const ev = (kind, actor, refId, payload = {}) => ({ kind, actor, refId, payload });

test("hard-pack taskType is preserved without changing legacy type support", () => {
  const round = profileRun({ name: "hard", metadata, tasks: [{ key: "one", taskType: "calendar", group: "H4" }, tasks[1]], events: [], runs: [] });
  assert.deepEqual(round.cards.map((card) => card.type), ["calendar", "docs"]);
});

test("profiles count finished cards, first-pass rate, rejection reasons and review catches per member and card type", () => {
  const events = [
    ev("item.submitted", "a", "i1"),
    ev("item.reviewed", "b", "i1", { verdict: "changes", previousOwner: "a", by: "b", comment: "漏了  稀疏数组" }),
    ev("item.submitted", "a", "i1"),
    ev("item.reviewed", "b", "i1", { verdict: "approve", previousOwner: "a", by: "b" }),
    ev("item.submitted", "b", "i2"),
    ev("item.reviewed", "human-owner", "i2", { verdict: "approve", previousOwner: "b", by: "human-owner" }),
  ];
  const runs = [
    { runId: "r1", agentId: "a", itemId: "i1", purpose: "task", durationMs: 1000 },
    { runId: "r2", agentId: "a", itemId: "i1", purpose: "task", durationMs: 2000 },
    { runId: "r3", agentId: "b", itemId: "i2", purpose: "task", durationMs: 500 },
    { runId: "r4", agentId: "b", itemId: "i1", purpose: "review", durationMs: 900 },
  ];
  const costs = [{ runId: "r1", estimatedCostUsd: 0.1 }, { runId: "r2", reportedCostUsd: 0.2 }];
  const round = profileRun({ name: "round-1", metadata, tasks, events, runs, costs });
  const members = aggregateProfiles([round]);

  assert.deepEqual(members.a.types.storage, { finished: 1, firstPass: 0, rejectedTimes: 1, taskRuns: 2, durationMs: 3000, costUsd: 0.30000000000000004 });
  assert.equal(members.a.rejectionReasons[0].comment, "漏了 稀疏数组");
  assert.equal(members.b.types.docs.finished, 1);
  assert.equal(members.b.types.docs.firstPass, 1);
  assert.deepEqual({ ...members.b.reviews, catches: members.b.reviews.catches.length }, { given: 2, approve: 1, changes: 1, escalate: 0, catches: 1 });
  assert.equal(members.a.rounds, 1);

  const md = formatProfiles({ generatedAt: "t", rounds: [round], excluded: [], members });
  assert.match(md, /\| a \| 1 \| — \| 1／0% \| 1 \| 0\.30 \|/);
});
