import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { output, read, save } from './prepare.mjs';

export function verdict(answer) {
  const text = answer.trim().replaceAll('**', '');
  const match = /^(通过|退回)[。:：\s]+([\s\S]+)$/.exec(text);
  assert(match, '无法识别结论，保留原回答供核对');
  return match[1];
}

export function replay(scores, mode, reviews = []) {
  const escalated = [], failed = [];
  let localReference = 0, reviewUsd = 0, escalationUsd = 0, publicCount = 0;
  for (const [key, { checked, codex }] of Object.entries(scores)) {
    localReference += checked.usd;
    const review = reviews.find(entry => entry.member === 'pi' && entry.key === key);
    if (mode === 'pi' || mode === 'dsh') assert(review, `缺少 ${key} 的审核`);
    if (review && checked.publicPassed) {
      reviewUsd += review.usd;
      if (review.source === 'local') localReference += review.reference;
    }
    const upgrade = !checked.publicPassed || (mode === 'perfect' ? !checked.hiddenPassed : review?.reject);
    if (upgrade) {
      escalated.push(key);
      escalationUsd += codex.usd;
    }
    const final = upgrade ? codex : checked;
    if (final.publicPassed) publicCount++;
    if (!final.hiddenPassed) failed.push(key);
  }
  const usd = reviewUsd + escalationUsd;
  return { mode, escalated, failed, publicCount, hiddenCount: Object.keys(scores).length - failed.length,
    reviewUsd, escalationUsd, usd, withLocalReference: usd + localReference };
}

function score() {
  const { scores, cases } = read(join(output, 'manifest.json'));
  const scenarios = [replay(scores, 'perfect'), replay(scores, 'public')];
  const reviews = {};
  for (const reviewer of ['pi', 'dsh']) {
    const file = id => join(output, `${reviewer}-${id}.json`);
    if (!cases.every(entry => existsSync(file(entry.id)))) continue;
    const rows = cases.map(({ id, member, key, hiddenPassed }) => {
      const record = read(file(id));
      assert.equal(record.id, id);
      return { id, member, key, hiddenPassed, reject: verdict(record.answer) === '退回',
        usd: record.usd, reference: record.reference, source: record.source };
    });
    const count = (passed, reject) => rows.filter(row => row.hiddenPassed === passed && row.reject === reject).length;
    const totals = { caught: count(false, true), missed: count(false, false),
      falseAlarms: count(true, true), correctPasses: count(true, false),
      usd: rows.reduce((sum, row) => sum + row.usd, 0), reference: rows.reduce((sum, row) => sum + row.reference, 0) };
    reviews[reviewer] = { ...totals, rows };
    console.log(reviewer, totals);
    scenarios.push(replay(scores, reviewer, rows));
  }
  save(join(output, 'summary.json'), { scenarios, reviews });
  console.table(scenarios);
}

if (import.meta.main) score();
