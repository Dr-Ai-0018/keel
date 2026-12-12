import assert from 'node:assert/strict';
import { join } from 'node:path';
import { output, read } from './prepare.mjs';
import { additionalModels, loadBatch, loadReview } from './score.mjs';

export function preflight(cases, prices, lookup = loadReview) {
  const trials = [], pending = [];
  let spent = 0;
  for (const [reviewer, model] of Object.entries(additionalModels)) {
    const missing = [];
    for (const { id } of cases) {
      const record = lookup(reviewer, id);
      if (record === undefined) missing.push({ reviewer, id });
      else spent += Math.max(record.usd, record.reference);
    }
    if (!missing.length) continue;
    const rates = prices.models[model];
    assert(['input', 'output', 'cacheRead'].every(key => Number.isFinite(rates?.[key]) && rates[key] >= 0)
      && rates.input > 0 && rates.output > 0, `缺少 ${model} 的完整单价，停止审核`);
    if (missing.length === cases.length) trials.push(missing[0]);
    pending.push(...missing);
  }
  assert(Number.isFinite(spent) && spent <= 3 && (!pending.length || spent < 3), '费用不明或已达 3 美元上限');
  return { spent, trials, remaining: pending.length };
}

if (import.meta.main) {
  const { cases } = loadBatch();
  const prices = read(join(output, '../pricing/prices.json'));
  try {
    console.log(preflight(cases, prices));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
