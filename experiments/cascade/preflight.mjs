import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { output, read } from './prepare.mjs';
import { additionalModels, loadBatch, loadReview } from './score.mjs';

export const budget = 3;

export function quote(reviewer, prices) {
  const priceModel = reviewer === 'codex' ? 'gpt-6.2-astra' : additionalModels[reviewer];
  const rates = prices.models[priceModel];
  assert(['input', 'output', 'cacheRead'].every(key => Number.isFinite(rates?.[key]) && rates[key] >= 0)
    && rates.input > 0 && rates.output > 0, `缺少 ${priceModel} 的完整单价，停止审核`);
  return { priceModel, rates };
}

export function interruptionCost(record, prices) {
  assert.equal(record.model, additionalModels.grok);
  assert(record.status === 'pending' && record.exit === null && !record.usage);
  assert(Number.isSafeInteger(record.attempts) && record.attempts > 0, '需先核实中断前的请求次数');
  const { rates } = quote('grok', prices);
  return record.attempts * 32_000 * (rates.input + rates.output) / 1e6;
}

export function archivedBudget(cases, prices, selected) {
  const interrupted = readdirSync(output).filter(name => /^interrupted-.*\.json$/.test(name));
  const reserved = interrupted.reduce((total, name) => total + interruptionCost(read(join(output, name)), prices), 0);
  return { ...preflight(cases, prices, loadReview, selected, reserved), reserved };
}

export function preflight(cases, prices, lookup = loadReview, selected = Object.keys(additionalModels), reserved = 0) {
  const trials = [], pending = [];
  const nextMinimum = {};
  let spent = reserved;
  for (const reviewer of Object.keys(additionalModels)) {
    const missing = [];
    let peak = 0;
    for (const { id } of cases) {
      const record = lookup(reviewer, id);
      if (record === undefined) missing.push({ reviewer, id });
      else {
        const cost = Math.max(record.usd, record.reference);
        spent += cost;
        peak = Math.max(peak, cost);
      }
    }
    if (!missing.length || !selected.includes(reviewer)) continue;
    quote(reviewer, prices);
    nextMinimum[reviewer] = Math.max(0.1, peak * 1.5);
    if (missing.length === cases.length) trials.push(missing[0]);
    pending.push(...missing);
  }
  assert(Number.isFinite(spent) && spent <= budget && (!pending.length || spent < budget), '费用不明或已达 3 美元上限');
  return { spent, trials, remaining: pending.length, nextMinimum };
}

if (import.meta.main) {
  const { cases } = loadBatch();
  const prices = read(join(output, '../pricing/prices.json'));
  try {
    console.log(archivedBudget(cases, prices));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
