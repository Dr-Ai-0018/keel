import assert from "node:assert/strict";
import { test } from "node:test";
import { supervise } from "../run.mjs";
import { loadPrices, summarizeRunCosts } from "../usage.mjs";

const fixture = new URL("./fixtures/prices.json", import.meta.url);
const tokens = { inputTokens: 1_000_000, outputTokens: 500_000, cachedInputTokens: 200_000,
  cacheCreationTokens: 100_000, inputTokensIncludesCache: true };

test("reported cost, token pricing, explicit zero and missing prices remain distinct", async () => {
  const prices = await loadPrices(fixture);
  prices.models.noCache = { ...prices.models["mock-token"], cacheRead: null };
  prices.models.flat = { input: null, output: null, cacheRead: null, cacheWrite: null, perCall: 0.05 };
  Object.assign(prices.members, { "agy-member": null, "grok-member": "noCache", "pi-secretary": "flat" });
  const events = [{ kind: "run.finished", actor: "codex-member", payload: { runId: "estimate", usage: tokens } }];
  const runs = [
    { runId: "actual", agentId: "claude-member", state: "finished", usage: { ...tokens, totalCostUsd: 0.35 } },
    { runId: "estimate", agentId: "codex-member", state: "finished", usage: { ...tokens, outputTokens: 2 } },
    { runId: "zero", agentId: "pi-member", state: "finished", usage: { ...tokens, totalCostUsd: 0 } },
    { runId: "unpriced", agentId: "agy-member", state: "finished", usage: tokens },
    { runId: "missing-rate", agentId: "grok-member", state: "finished", usage: tokens },
    { runId: "flat", agentId: "pi-secretary", state: "finished" },
    { runId: "missing-usage", agentId: "dsh-member", state: "finished" },
  ];
  const metrics = summarizeRunCosts(events, runs, prices, Object.keys(prices.members));
  assert.deepEqual(metrics.coverage, { runs: 7, tokens: 5, costUsd: 4, reported: 2, estimated: 2, noPrice: 2, noUsage: 1 });
  assert.equal(metrics.reportedCostUsd, 0.35);
  assert.equal(metrics.estimatedCostUsd, 2.59);
  assert.equal(metrics.costUsd, 2.94);
  const codex = metrics.memberUsage.find(({ agentId }) => agentId === "codex-member");
  assert.equal(codex.estimatedCostUsd, 2.54);
  assert.equal(codex.tokens, 1_600_000);
  assert.equal(metrics.runCosts.find(({ runId }) => runId === "zero").reportedCostUsd, 0);
  assert.equal(metrics.runCosts.find(({ runId }) => runId === "missing-rate").costStatus, "no_price");
  assert.equal(summarizeRunCosts(events, runs).costUsd, null);
});

test("estimated cost stops the next assignment and drains already running work", async () => {
  const prices = await loadPrices(fixture);
  const agentIds = ["codex-member", "claude-member", "agy-member"];
  const items = ["first", "next", "in-flight"].map((id) => ({ id, status: "active", zone: "tasks", payload: {} }));
  const ledger = [{ seq: 1, kind: "run.started", actor: "agy-member", refId: "in-flight", payload: { runId: "other", purpose: "task" } }];
  let drainPolls = 0;
  let quiesced = false;
  const mutations = [];
  const actions = [];
  const api = async (method, route, body) => {
    if (route.startsWith("/api/events?")) {
      if (quiesced && ++drainPolls === 3) {
        ledger.push({ seq: 4, kind: "run.finished", actor: "agy-member", refId: "in-flight", payload: { runId: "other" } });
      }
      const after = Number(new URLSearchParams(route.split("?")[1]).get("afterSeq"));
      return { events: ledger.filter(({ seq }) => seq > after) };
    }
    if (method === "GET" && route === "/api/budget") return { exhausted: false };
    if (route.startsWith("/api/runs?")) return { runs: [] };
    if (route === "/api/board") return { items };
    mutations.push([method, route, body]);
    if (route === "/api/items/first/assign") {
      ledger.push({ seq: 2, kind: "run.started", actor: body.agentId, refId: "first", payload: { runId: "first-run" } },
        { seq: 3, kind: "run.finished", actor: body.agentId, refId: "first", payload: { runId: "first-run", usage: tokens } });
      return { runId: "first-run" };
    }
    assert.equal(route, "/api/budget");
  };
  const result = await supervise({ api, quiesce: async () => { quiesced = true; }, prices,
    tasks: items.slice(0, 2).map(({ id }) => ({ key: id, dependsOn: [] })),
    metadata: { condition: "C0", agentIds, itemIds: { first: "first", next: "next" }, stallMs: 500, budgetUsd: 1 },
    log: async () => {}, events: [], actions, recovery: { offset: 0, missed: new Map(), pending: new Map() },
    deadline: Date.now() + 5_000,
  });
  assert.equal(result, "budget_exhausted");
  assert.equal(quiesced, true);
  assert.ok(drainPolls >= 3);
  assert.deepEqual(actions.map(({ kind, itemId }) => [kind, itemId]), [["assign", "first"]]);
  assert.deepEqual(mutations.map(([method, route]) => [method, route]), [["POST", "/api/items/first/assign"], ["PATCH", "/api/budget"]]);
  assert.deepEqual(mutations.at(-1)[2], { maxRuns: 0 });
});
