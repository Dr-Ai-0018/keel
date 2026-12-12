import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { output, read, save } from './prepare.mjs';

const limit = 0.5;
const overlay = join(output, 'readonly.patch.yml');

function profile(entry, args) {
  const result = spawnSync(process.execPath, [entry, '--profile', 'headless', ...args, '--dump-config'],
    { cwd: tmpdir(), windowsHide: true, encoding: 'utf8' });
  assert.equal(result.status, 0, '无法核实 dsh 只读配置');
  return result.stdout.split(/^- id: /m).slice(1);
}

export function restrict(entry) {
  const blocks = profile(entry, []);
  const ids = blocks.map(block => block.split(/\r?\n/)[0]).filter(id =>
    /^(tool-(?!registry)|skill|upstream-skills|subagent|mcp|agent-instructions|attachment-local|session-title-llm|llm-retry|remote-access|user-questions)/.test(id));
  assert(['tool-fs', 'tool-bash', 'tool-pwsh', 'tool-web', 'tool-subagent'].every(id => ids.includes(id)));
  writeFileSync(overlay, ids.map(id => `- id: ${id}\n  disabled: true\n`).join(''));
  const args = ['--patch', overlay];
  const effective = profile(entry, args);
  assert(effective.some(block => /^agent-default-model\s/.test(block) && /model: (?:[\w-]+\/)?deepseek-v4\.1-flash\s/.test(block)));
  for (const block of effective) {
    const id = block.split(/\r?\n/)[0];
    if (ids.includes(id)) assert.match(block.split('\n').find(line => /^  disabled:/.test(line)) ?? '', /disabled: true/, id);
  }
  return ['--profile', 'headless', ...args, '--json', '--permission-mode', 'read-only', '--approval-policy', 'never'];
}

export function bill(usage, rates) {
  const input = usage.input ?? usage.inputTokens ?? usage.input_tokens;
  const outputTokens = usage.output ?? usage.outputTokens ?? usage.output_tokens;
  const cacheRead = usage.cacheRead ?? usage.cacheReadTokens ?? usage.cache_read_input_tokens ?? usage.cache_read_tokens ?? 0;
  const cacheWrite = usage.cacheWrite ?? usage.cacheWriteTokens ?? usage.cache_creation_input_tokens ?? 0;
  const reported = usage.totalCostUsd ?? usage.total_cost_usd ?? usage.cost?.total;
  assert([input, outputTokens, cacheRead].every(count => Number.isSafeInteger(count) && count >= 0) && cacheWrite === 0, '无法确定用量，停止审核');
  const reference = (input * rates.input + outputTokens * rates.output + cacheRead * rates.cacheRead) / 1e6;
  const usd = reported > 0 ? reported : reference;
  assert(Number.isFinite(usd) && usd > 0);
  return { input, output: outputTokens, cacheRead, cacheWrite, usd, reference, source: reported > 0 ? 'reported' : 'estimated' };
}

export function checkBudget(previous, cost) {
  const total = previous + Math.max(cost.usd, cost.reference);
  assert(total < limit, '已达审核预算或费用不明');
  return total;
}

function spent() {
  let total = 0;
  for (const name of readdirSync(output).filter(name => /^dsh-.*\.json$/.test(name))) {
    const record = read(join(output, name));
    assert(record.usd > 0 && record.answer, '上次审核未完成，请核实费用后再继续');
    total = checkBudget(total, record);
  }
  return total;
}

export async function runDsh(invoke, cwd, args, prompt, id, rates) {
  const previous = spent();
  const pending = join(output, `dsh-${id}.json`);
  writeFileSync(pending, '{}', { flag: 'wx' });
  let step, final, answer;
  const events = [];
  await invoke(cwd, [...args, prompt], event => {
    const { type, phase, usage } = event;
    const summary = { type, phase };
    events.push(summary);
    if (usage) {
      summary.usage = Object.fromEntries(Object.entries(usage).filter(([, value]) => typeof value === 'number'));
      const cost = bill(usage, rates);
      save(pending, { events, ...cost });
      checkBudget(previous, cost);
      if (type === 'status' && phase === 'step_end') {
        assert(!step, '出现第二次模型调用，停止审核');
        step = cost;
      }
      if (type === 'final' || type === 'result') final = cost;
    }
    if (/tool|error|fail/.test(type) || /tool/.test(phase)) throw new Error('审核异常或请求调用工具');
    if (/message|final|result|assistant/.test(type)) answer = event.text ?? event.content ?? event.result ?? event.output ?? event.message?.content ?? answer;
  });
  assert((final || step) && typeof answer === 'string' && answer, '缺少 dsh 用量或回答');
  return { answer, model: 'deepseek-v4.1-flash', ...(final ?? step), events };
}
