import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { hash, output, read, save } from './prepare.mjs';
import { restrict, runDsh } from './dsh.mjs';
import { verdict } from './score.mjs';

const { cases, rates } = read(join(output, 'manifest.json'));
const reviewer = process.argv[2];
assert(['pi', 'dsh'].includes(reviewer), '用法：node experiments/cascade/review.mjs pi|dsh');
const launcher = execFileSync('where.exe', [`${reviewer}.cmd`], { encoding: 'utf8' }).split(/\r?\n/)[0];
const entry = resolve(dirname(launcher), reviewer === 'pi'
  ? '../@earendil-works/pi-coding-agent/dist/bundle/cli.js' : 'node_modules/@deepseek-ai/dsh/lib/bin.js');
assert(existsSync(entry));

function piArgs(prompt) {
  return ['--mode', 'json', '--print', prompt, '--model', 'qwen4-35b-a3b', '--no-extensions', '--no-approve',
    '--no-context-files', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-session', '--no-tools', '--no-mcp'];
}

async function invoke(cwd, args, onEvent) {
  const child = spawn(process.execPath, [entry, ...args], { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], timeout: 600_000 });
  const closed = new Promise((done, fail) => {
    child.once('error', fail);
    child.once('close', done);
  });
  child.stderr.resume();
  try {
    for await (const line of createInterface({ input: child.stdout })) {
      if (line.startsWith('{')) onEvent(JSON.parse(line));
    }
    assert.equal(await closed, 0, '审核进程异常结束');
  } finally {
    if (child.exitCode === null) child.kill();
  }
}

async function runPi(cwd, prompt) {
  let result;
  await invoke(cwd, piArgs(prompt), event => {
    if (event.type !== 'message_end' || event.message.role !== 'assistant') return;
    const { model, content, usage } = event.message;
    assert.equal(model, 'qwen4-35b-a3b');
    assert(!result && !content.some(part => part.type === 'toolCall'));
    const answer = content.filter(part => part.type === 'text').map(part => part.text).join('');
    const { input, output, cacheRead = 0, cacheWrite = 0 } = usage;
    const price = rates.pi;
    const reference = (input * price.input + output * price.output + cacheRead * price.cacheRead + cacheWrite * price.cacheWrite) / 1e6;
    result = { answer, model, input, output, cacheRead, cacheWrite, usd: 0, source: 'local', reference };
  });
  assert(result?.answer, '缺少 pi 回答');
  return result;
}

const resultPath = (name, id) => join(output, `${name}-${id}.json`);
let dshArgs;
if (reviewer === 'dsh') {
  for (const { id } of cases) verdict(read(resultPath('pi', id)).answer);
  dshArgs = restrict(entry);
}
for (const { id } of cases) {
  const file = resultPath(reviewer, id);
  const cached = existsSync(file);
  if (!cached) {
    const cwd = mkdtempSync(join(tmpdir(), 'cascade-review-'));
    const copy = join(cwd, 'review.txt');
    copyFileSync(join(output, `${id}.txt`), copy);
    const prompt = readFileSync(copy, 'utf8');
    assert.equal(hash(prompt).slice(0, 12), id);
    const started = Date.now();
    const result = reviewer === 'pi' ? await runPi(cwd, prompt) : await runDsh(invoke, cwd, dshArgs, prompt, id, rates.dsh);
    save(file, { id, ...result, seconds: (Date.now() - started) / 1000 });
    assert.deepEqual(readdirSync(cwd), ['review.txt']);
    assert.equal(readFileSync(copy, 'utf8'), prompt);
  }
  const record = read(file);
  assert.equal(record.id, id, '上次审核未完成，需核实费用');
  console.log(reviewer, id, verdict(record.answer), record.seconds, record.usd);
  if (!cached && process.argv.includes('--one')) break;
}
