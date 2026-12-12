import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bill, checkBudget } from './dsh.mjs';
import { replay, verdict } from './score.mjs';

const correct = { publicPassed: true, hiddenPassed: true, usd: 0.01 };
const wrong = { publicPassed: true, hiddenPassed: false, usd: 0.02 };
const scores = {
  first: { checked: wrong, codex: correct },
  second: { checked: correct, codex: wrong },
};

test('公开验收不一定能发现错误，完美审核只升级做错的题', () => {
  assert.deepEqual(replay(scores, 'public').failed, ['first']);
  const result = replay(scores, 'perfect');
  assert.deepEqual(result.escalated, ['first']);
  assert.equal(result.hiddenCount, 2);
  assert.equal(result.usd, 0.01);
});

test('误退可能换回错误答案，单独审核对照组不计入分活成本', () => {
  const result = replay(scores, 'dsh', [
    { key: 'first', member: 'pi', reject: false, usd: 0.001 },
    { key: 'second', member: 'pi', reject: true, usd: 0.002 },
    { key: 'first', member: 'codex', reject: true, usd: 0.003 },
  ]);
  assert.equal(result.hiddenCount, 0);
  assert.equal(result.reviewUsd, 0.003);
  assert.equal(result.escalationUsd, 0.02);
  assert.throws(() => replay(scores, 'pi', []));
  assert.throws(() => verdict('不确定'));
  assert.equal(verdict('退回\n理由：有反例'), '退回');
});

test('有上报金额时不叠加估算，费用不明或触及预算时停止', () => {
  const rates = { input: 0.3, output: 1.2, cacheRead: 0.006 };
  const usage = { inputTokens: 1000, outputTokens: 100, cacheRead: 3000 };
  const cost = bill(usage, rates);
  assert.equal(cost.usd, 0.000438);
  assert.equal(bill({ ...usage, totalCostUsd: 0.01 }, rates).usd, 0.01);
  assert.throws(() => bill({}, rates));
  assert.throws(() => checkBudget(0.4999, cost));
  assert.throws(() => checkBudget(0.25, { usd: 0.25, reference: 0.1 }));
  assert.throws(() => checkBudget(0.1, {}));
  assert.equal(checkBudget(0, cost), cost.usd);
});
