import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bill } from './dsh.mjs';
import { hash, output, read, save } from './prepare.mjs';
import { archivedBudget, budget, quote } from './preflight.mjs';
import { additionalModels, loadBatch, loadReview, verdict } from './score.mjs';

function argsFor(reviewer, prompt) {
  const model = additionalModels[reviewer];
  if (reviewer === 'agy') return [`--print=${prompt}`, '--output-format', 'stream-json', '--disable-slash-commands',
    '--mode', 'plan', '--sandbox', '--model', `${model}-low`];
  if (reviewer === 'grok') return ['-p', prompt, '--output-format', 'stream-json', '--model', model,
    '--tools', 'read_file', '--disable-web-search', '--no-subagents', '--no-memory', '--max-turns', '1',
    '--permission-mode', 'dontAsk', '--verbatim', '--system-prompt-override',
    '只审给出的材料，不调用工具，直接按要求给出两行结论。请简短思考，推理预算 512 tokens，不要反复检查。'];
  return ['exec', '-p', 'pro20x', '-m', model, '--sandbox', 'read-only', '--ephemeral', '--skip-git-repo-check',
    '-c', 'model_reasoning_effort="low"', '-c', 'web_search="disabled"', '-c', 'features.apps=false',
    '-c', 'features.shell_tool=false', '-c', 'features.memories=false', '-c', 'features.plugins=false',
    '-c', 'project_doc_max_bytes=0', '-c', 'features.multi_agent=false',
    '-c', `model_instructions_file=${JSON.stringify(join(import.meta.dirname, 'readonly.txt'))}`, '--json', '-'];
}

export function extract(reviewer, events) {
  const types = new Set();
  let answer, usage, reported, model, failed = false, startupError = false, turnWarning = false;
  for (const event of events) {
    const kind = event.event ?? event.type;
    const step = event.step_update;
    const result = event.result && typeof event.result === 'object' ? event.result : event;
    types.add(step?.step_type ?? event.item?.type ?? kind);
    model ??= event.init?.model ?? event.model ?? event.message?.model;
    if ((kind === 'error' || event.item?.type === 'error') && reviewer === 'codex') {
      if (types.has('turn.started')) turnWarning = true;
      else startupError = true;
      continue;
    }
    if (kind === 'error' || kind === 'turn.failed' || event.is_error || result.is_error || /ERROR|FAILED/i.test(result.status)) failed = true;
    if (event.message?.content?.some?.(part => part.type === 'tool_use') ||
      (event.item && !['agent_message', 'reasoning'].includes(event.item.type)) ||
      (step && !['user_input', 'agent_response'].includes(step.step_type)) || /tool|command|search/i.test(kind)) failed = true;
    if (kind === 'item.completed' && event.item.type === 'agent_message') answer = event.item.text;
    if (kind === 'turn.completed') usage = event.usage;
    if (kind === 'result') {
      answer = result.response ?? result.result ?? result.text;
      usage = result.usage;
      reported = result.total_cost_usd;
    }
  }
  if (turnWarning && !types.has('turn.completed')) failed = true;
  return { types: [...types], answer, usage, reported, observedModel: model, failed, startupError, turnWarning };
}

export function charge(reviewer, result, rates) {
  const { usage, reported } = result;
  assert(usage, '缺少用量');
  const cacheRead = usage.cached_input_tokens ?? usage.cache_read_input_tokens ?? usage.cache_read_tokens ?? usage.cacheReadTokens ?? 0;
  const input = reviewer === 'codex' ? usage.input_tokens - cacheRead : usage.input_tokens;
  const cost = bill({ ...usage, input, cacheRead, cacheWrite: usage.cache_write_input_tokens ?? usage.cacheWrite,
    totalCostUsd: reported ?? usage.totalCostUsd ?? usage.total_cost_usd }, rates);
  return { ...cost, usd: Math.max(cost.usd, cost.reference), source: cost.reference > cost.usd ? 'estimated' : cost.source };
}

function run(reviewer, id, prices, spent) {
  const { priceModel, rates } = quote(reviewer, prices);
  const file = join(output, `${reviewer}-${id}.json`);
  const prompt = readFileSync(join(output, `${id}.txt`), 'utf8');
  assert.equal(hash(prompt).slice(0, 12), id);
  const cwd = mkdtempSync(join(tmpdir(), 'cascade-review-'));
  const copy = join(cwd, 'review.txt');
  const started = Date.now();
  try {
    writeFileSync(copy, prompt);
    const record = { id, model: additionalModels[reviewer], priceModel, status: 'pending' };
    writeFileSync(file, JSON.stringify(record), { flag: 'wx' });
    const child = spawnSync(`${reviewer}.exe`, argsFor(reviewer, prompt), { cwd, windowsHide: true,
      input: reviewer === 'codex' ? prompt : '', encoding: 'utf8', timeout: 1_200_000, maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, GROK_DISABLE_AUTOUPDATER: '1', PWD: cwd } });
    const events = child.stdout.split(/\r?\n/).filter(line => line.startsWith('{')).map(line => JSON.parse(line));
    const result = extract(reviewer, events);
    Object.assign(record, result, { exit: child.status, seconds: (Date.now() - started) / 1000 });
    save(file, record);
    console.log(reviewer, id, child.status, result.types, result.observedModel, result.usage, result.reported);
    assert.equal(child.status, 0);
    assert(!result.failed, '审核异常或使用了工具');
    if (result.observedModel) assert([record.model, `${record.model}-low`, `${record.model}-medium`].includes(result.observedModel), '型号不符');
    assert.deepEqual(readdirSync(cwd), ['review.txt']);
    assert.equal(readFileSync(copy, 'utf8'), prompt);
    const cost = charge(reviewer, result, rates);
    assert(spent + cost.usd <= budget, '超过审核预算');
    const decision = verdict(result.answer);
    save(file, { ...record, ...cost, status: 'completed' });
    console.log(decision, cost.usd, '累计', spent + cost.usd);
  } finally {
    unlinkSync(copy);
    rmdirSync(cwd);
  }
}

if (import.meta.main) {
  const reviewer = process.argv[2];
  assert(Object.hasOwn(additionalModels, reviewer), '请指定 agy、grok 或 codex');
  const { cases } = loadBatch();
  const prices = read(join(output, '../pricing/prices.json'));
  const trial = process.argv.includes('--trial');
  const size = entry => statSync(join(output, `${entry.id}.txt`)).size;
  const queue = reviewer === 'grok' && !trial ? cases.toSorted((left, right) => size(left) - size(right)) : cases;
  for (const { id } of queue) {
    const { spent, trials, nextMinimum } = archivedBudget(cases, prices, [reviewer]);
    if (trial && !trials.length) break;
    if (loadReview(reviewer, id)) continue;
    if (!trial) assert(Object.keys(additionalModels).every(name => cases.some(entry => loadReview(name, entry.id))), '先完成三位试跑');
    assert(spent + nextMinimum[reviewer] <= budget, '剩余预算不足以安全发起下一次审核');
    run(reviewer, id, prices, spent);
    if (trial || process.argv.includes('--one')) break;
  }
}
