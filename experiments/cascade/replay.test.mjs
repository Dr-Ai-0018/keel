import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bill, checkBudget } from './dsh.mjs';
import { preflight } from './preflight.mjs';
import { replay, summarize, verdict } from './score.mjs';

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
  assert.throws(() => replay(scores, 'agy', []));
  assert.throws(() => verdict(undefined));
  assert.throws(() => verdict('通过\n'));
  assert.throws(() => verdict('不确定'));
  assert.equal(verdict('退回\n理由：有反例'), '退回');
});

test('只有原题没写明的空白规则单列，不能按题名排除其他漏判', () => {
  const pass = { hiddenPassed: false, reject: false, usd: 0, reference: 0.01 };
  const totals = summarize([
    { ...pass, id: '76b343a34fbb', key: 'tags' },
    { ...pass, id: '137344af2f58', key: 'budget' },
    { ...pass, id: 'other', key: 'tags' },
    { ...pass, hiddenPassed: true, reject: true },
  ]);
  assert.deepEqual(totals, { caught: 0, missed: 1, unspecified: 2, falseAlarms: 1, correctPasses: 0, usd: 0, reference: 0.04 });
});

test('退回理由必须指出隐藏失败点，不能把无关理由算成发现', () => {
  const row = { id: '76b343a34fbb', hiddenPassed: false, reject: true, usd: 0.01, reference: 0.01 };
  assert.throws(() => summarize([row]), /人工核对/);
  assert.equal(summarize([{ ...row, matchesFailure: false }]).unspecified, 1);
  assert.equal(summarize([{ ...row, matchesFailure: true }]).caught, 1);
});

test('试跑前检查三位的准确型号，不拿旧型号价格代替', () => {
  const cases = [{ id: 'first' }, { id: 'second' }];
  const rate = { input: 1, output: 2, cacheRead: 0.1 };
  const models = { 'gemini-4-neon': rate, 'grok-4.7': rate, 'gpt-6.1-sol': rate };
  const empty = () => undefined;
  assert.throws(() => preflight(cases, { models }, empty), /gpt-6\.3-astra/);
  models['gpt-6.3-astra'] = { ...rate, input: null };
  assert.throws(() => preflight(cases, { models }, empty), /单价/);
  models['gpt-6.3-astra'] = rate;
  const cached = (reviewer, id) => reviewer === 'agy' && id === 'first' ? { usd: 0.01, reference: 0.02 } : undefined;
  assert.deepEqual(preflight(cases, { models }, cached), {
    spent: 0.02, trials: [{ reviewer: 'grok', id: 'first' }, { reviewer: 'codex', id: 'first' }], remaining: 5,
  });
  assert.throws(() => preflight(cases, { models }, () => ({})), /费用不明/);
  assert.throws(() => preflight(cases, { models }, (_, id) => id === 'first' ? { usd: 1, reference: 0.8 } : undefined), /上限/);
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
