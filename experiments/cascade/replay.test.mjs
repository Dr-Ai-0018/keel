import assert from 'node:assert/strict';
import { test } from 'node:test';
import { charge, extract } from './additional.mjs';
import { bill, checkBudget } from './dsh.mjs';
import { interruptionCost, preflight, quote } from './preflight.mjs';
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

test('仅指定的估算价可用于 GPT，其他成员能独立检查单价但共享预算', () => {
  const cases = [{ id: 'first' }, { id: 'second' }];
  const rate = { input: 1, output: 2, cacheRead: 0.1 };
  const models = { 'gemini-4-neon': rate, 'grok-4.7': rate, 'gpt-6.1-sol': rate };
  const empty = () => undefined;
  assert.throws(() => preflight(cases, { models }, empty), /gpt-6\.2-astra/);
  assert.equal(preflight(cases, { models }, empty, ['agy', 'grok']).remaining, 4);
  models['gpt-6.2-astra'] = { ...rate, input: null };
  assert.throws(() => preflight(cases, { models }, empty), /单价/);
  models['gpt-6.2-astra'] = rate;
  assert.equal(quote('codex', { models }).priceModel, 'gpt-6.2-astra');
  const cached = (reviewer, id) => reviewer === 'agy' && id === 'first' ? { usd: 0.01, reference: 0.02 } : undefined;
  assert.deepEqual(preflight(cases, { models }, cached), {
    spent: 0.02, trials: [{ reviewer: 'grok', id: 'first' }, { reviewer: 'codex', id: 'first' }], remaining: 5,
    nextMinimum: { agy: 0.1, grok: 0.1, codex: 0.1 },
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

test('缓存只计一次，输出已含推理，预算取上报和估算中的较大值', () => {
  const rates = { input: 8, output: 40, cacheRead: 0.4 };
  const usage = { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 100, reasoning_output_tokens: 60 };
  const cost = charge('codex', { usage }, rates);
  assert.equal(cost.input, 200);
  assert.equal(cost.usd, 0.00592);
  assert.throws(() => charge('codex', { usage: { ...usage, cached_input_tokens: 1200 } }, rates));
  const gemini = { input_tokens: 1000, output_tokens: 100, thinking_tokens: 80, cache_read_tokens: 100 };
  assert.equal(charge('agy', { usage: gemini, reported: 0.001 }, rates).usd, 0.01204);
  assert.equal(charge('grok', { usage, reported: 0.03 }, rates).usd, 0.03);
  const grok = { inputTokens: 7803, outputTokens: 20493, cacheReadTokens: 1152, reasoningTokens: 20428 };
  assert.equal(charge('grok', { usage: grok }, { input: 2, output: 6, cacheRead: 0.5 }).usd, 0.13914);
  assert.throws(() => charge('agy', {}, rates));
});

test('中断按请求数预留费用，不能把未完成的回答当成通过', () => {
  const prices = { models: { 'grok-4.7': { input: 2, output: 6, cacheRead: 0.5 } } };
  const record = { model: 'grok-4.7', status: 'pending', exit: null };
  assert.throws(() => interruptionCost(record, prices));
  record.attempts = 1;
  assert.equal(interruptionCost(record, prices), 0.256);
  record.attempts = 2;
  assert.equal(interruptionCost(record, prices), 0.512);
  assert.throws(() => interruptionCost({ ...record, exit: 0 }, prices));
  assert.throws(() => preflight([{ id: 'one' }], prices, () => undefined, ['grok'], 3), /上限/);
  const lookup = (name, id) => id === 'one' && name === 'grok' ? { usd: 0.12, reference: 0.14 } : undefined;
  const check = preflight([{ id: 'one' }, { id: 'two' }], prices, lookup, ['grok'], 2.7);
  assert(check.spent < 3 && check.spent + check.nextMinimum.grok > 3);
});

test('区分启动提示和审核失败，拒绝工具调用或缺失的结束事件', () => {
  const startup = [{ type: 'error' }, { type: 'turn.started' }];
  assert.equal(extract('codex', startup).startupError, true);
  const warning = { type: 'item.completed', item: { type: 'error' } };
  assert.equal(extract('codex', [warning, ...startup]).failed, false);
  assert.equal(extract('codex', [...startup, warning]).failed, true);
  assert.equal(extract('codex', [...startup, { type: 'error' }]).failed, true);
  assert.equal(extract('grok', [{ type: 'assistant', message: { content: [{ type: 'tool_use' }] } }]).failed, true);
  assert.equal(extract('agy', [{ event: 'step_update', step_update: { step_type: 'run_command' } }]).failed, true);
  assert.throws(() => charge('codex', extract('codex', startup), {}));
});
