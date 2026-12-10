import { readJson } from "./common.mjs";

const amount = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0;
const dictionary = (value) => value && typeof value === "object" && !Array.isArray(value);
const rates = ["input", "output", "cacheRead", "cacheWrite", "perCall"];

export async function loadPrices(file) {
  try {
    const { currency, unit, models, members } = await readJson(file);
    if (currency !== "USD" || unit !== "per_1M_tokens" || !dictionary(models) || !dictionary(members)) throw new Error();
    const entries = Object.entries(models).map(([model, row]) => {
      if (row === null) return [model, row];
      if (!dictionary(row) || rates.some((key) => row[key] !== null && !amount(row[key]))) throw new Error();
      return [model, Object.fromEntries(rates.map((key) => [key, row[key]]))];
    });
    if (Object.values(members).some((model) => model !== null && typeof model !== "string")) throw new Error();
    return { currency, unit, models: Object.fromEntries(entries), members };
  } catch {
    throw new Error("实验价格表无法读取或格式无效，请检查 --prices 或 KEEL_EXP_PRICES 指定的文件。");
  }
}

export function collectRunUsage(events, runs) {
  const observed = new Map();
  for (const run of runs) {
    if (!run.usage && !["finished", "failed", "unsubmitted"].includes(run.state)) continue;
    observed.set(run.runId, { runId: run.runId, agentId: run.agentId,
      finished: !["running", "queued"].includes(run.state), usage: run.usage ?? {} });
  }
  for (const { kind, actor, payload } of events) {
    if ((kind !== "run.started" && kind !== "run.finished") || !payload.runId) continue;
    const { runId, usage } = payload;
    const row = observed.get(runId);
    observed.set(runId, { runId, agentId: actor ?? row?.agentId,
      finished: kind === "run.finished" || row?.finished, usage: { ...row?.usage, ...usage } });
  }
  return observed.values();
}

function tokenCounts(usage) {
  const { inputTokens, outputTokens, cachedInputTokens = 0, cacheCreationTokens = 0 } = usage;
  if (![inputTokens, outputTokens, cachedInputTokens, cacheCreationTokens].every(amount)) return null;
  return {
    input: usage.inputTokensIncludesCache ? Math.max(0, inputTokens - cachedInputTokens) : inputTokens,
    output: outputTokens, cacheRead: cachedInputTokens, cacheWrite: cacheCreationTokens,
  };
}

function runCost(row, prices) {
  const { runId, agentId, usage, finished } = row;
  const counts = tokenCounts(usage);
  const tokens = counts && Object.values(counts).reduce((sum, count) => sum + count, 0);
  const detail = { runId, agentId, tokens, reportedCostUsd: null, estimatedCostUsd: null };
  if (amount(usage.totalCostUsd)) return { ...detail, reportedCostUsd: usage.totalCostUsd, costStatus: "reported" };
  if (!prices) return { ...detail, costStatus: "unreported" };
  const model = Object.hasOwn(prices.members, agentId) ? prices.members[agentId] : null;
  const price = model && Object.hasOwn(prices.models, model) ? prices.models[model] : null;
  if (!price || !rates.some((key) => amount(price[key]))) return { ...detail, costStatus: "no_price" };
  const perCall = price.perCall ?? 0;
  if (amount(price.perCall) && !rates.slice(0, -1).some((key) => amount(price[key]))) {
    return finished ? { ...detail, estimatedCostUsd: perCall, costStatus: "estimated" }
      : { ...detail, costStatus: "no_usage" };
  }
  if (!counts) return { ...detail, costStatus: "no_usage" };
  if (Object.entries(counts).some(([key, count]) => count > 0 && !amount(price[key]))) {
    return { ...detail, costStatus: "no_price" };
  }
  const tokenCost = Object.entries(counts).reduce((sum, [key, count]) => sum + count / 1_000_000 * (price[key] ?? 0), 0);
  return { ...detail, estimatedCostUsd: tokenCost + perCall, costStatus: "estimated" };
}

const rounded = (value) => Number(value.toPrecision(15));

function summarize(rows, prices) {
  const tokenRows = rows.filter(({ tokens }) => tokens !== null);
  const reported = rows.filter(({ costStatus }) => costStatus === "reported");
  const estimated = rows.filter(({ costStatus }) => costStatus === "estimated");
  const reportedSum = reported.reduce((sum, row) => sum + row.reportedCostUsd, 0);
  const estimatedSum = estimated.reduce((sum, row) => sum + row.estimatedCostUsd, 0);
  const covered = reported.length + estimated.length;
  const observedTokens = tokenRows.reduce((sum, row) => sum + row.tokens, 0);
  const knownCostUsd = rounded(reportedSum + estimatedSum);
  return {
    tokens: tokenRows.length === rows.length ? observedTokens : null,
    observedTokens: tokenRows.length || !rows.length ? observedTokens : null,
    reportedCostUsd: reported.length ? rounded(reportedSum) : null,
    estimatedCostUsd: estimated.length ? rounded(estimatedSum) : null,
    knownCostUsd,
    costUsd: covered === rows.length || (prices && covered) ? knownCostUsd : null,
    coverage: { runs: rows.length, tokens: tokenRows.length, costUsd: covered,
      reported: reported.length, estimated: estimated.length,
      noPrice: rows.filter(({ costStatus }) => costStatus === "no_price").length,
      noUsage: rows.filter(({ costStatus }) => costStatus === "no_usage").length },
  };
}

export function summarizeRunCosts(events, runs, prices, agentIds) {
  const runCosts = Array.from(collectRunUsage(events, runs), (row) => runCost(row, prices));
  const summary = summarize(runCosts, prices);
  if (!agentIds) return summary;
  const byMember = new Map(agentIds.map((id) => [id, []]));
  for (const run of runCosts) {
    if (!run.agentId) continue;
    if (!byMember.has(run.agentId)) byMember.set(run.agentId, []);
    byMember.get(run.agentId).push(run);
  }
  return { ...summary, runCosts,
    memberUsage: [...byMember].map(([agentId, rows]) => ({ agentId, ...summarize(rows, prices) })) };
}
