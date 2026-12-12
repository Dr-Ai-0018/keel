import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { hash, output, read, save } from './prepare.mjs';

const unspecifiedWhitespace = new Set(['76b343a34fbb', '137344af2f58']);
export const additionalModels = { agy: 'gemini-4-neon', grok: 'grok-4.7', codex: 'gpt-6.3-astra' };

export function verdict(answer) {
  assert.equal(typeof answer, 'string', '审核没有完成');
  const text = answer.trim().replaceAll('**', '');
  const match = /^(通过|退回)[。:：\s]+([\s\S]+)$/.exec(text);
  assert(match && match[2].trim(), '无法识别结论，保留原回答供核对');
  return match[1];
}

export function loadBatch() {
  const manifest = read(join(output, 'manifest.json'));
  assert.equal(manifest.cases.length, 12);
  assert.equal(new Set(manifest.cases.map(entry => entry.id)).size, 12);
  for (const { id } of manifest.cases) {
    assert.match(id, /^[a-f0-9]{12}$/);
    assert.equal(hash(readFileSync(join(output, `${id}.txt`))).slice(0, 12), id, '审核材料已变化');
  }
  return manifest;
}

export function loadReview(reviewer, id) {
  const file = join(output, `${reviewer}-${id}.json`);
  if (!existsSync(file)) return undefined;
  const record = read(file);
  assert.equal(record.id, id, `${reviewer} ${id} 记录不完整或编号不符`);
  if (additionalModels[reviewer]) {
    assert.equal(record.model, additionalModels[reviewer]);
    assert.equal(record.status, 'completed', `${reviewer} ${id} 审核未完成`);
  }
  assert(Number.isFinite(record.usd) && (record.usd > 0 || (reviewer === 'pi' && record.usd === 0))
    && Number.isFinite(record.reference) && record.reference > 0, `${reviewer} ${id} 费用不明`);
  verdict(record.answer);
  return record;
}

export function summarize(rows) {
  const totals = { caught: 0, missed: 0, unspecified: 0, falseAlarms: 0, correctPasses: 0, usd: 0, reference: 0 };
  for (const row of rows) {
    totals.usd += row.usd;
    totals.reference += row.reference;
    if (row.hiddenPassed) {
      if (row.reject) totals.falseAlarms++;
      else totals.correctPasses++;
      continue;
    }
    if (row.reject) assert.equal(typeof row.matchesFailure, 'boolean', `${row.id} 需人工核对退回理由是否命中失败点`);
    if (row.reject && row.matchesFailure) totals.caught++;
    else if (unspecifiedWhitespace.has(row.id)) totals.unspecified++;
    else totals.missed++;
  }
  return totals;
}

export function replay(scores, mode, reviews = []) {
  const escalated = [], failed = [];
  let localReference = 0, reviewUsd = 0, escalationUsd = 0, publicCount = 0;
  for (const [key, { checked, codex }] of Object.entries(scores)) {
    localReference += checked.usd;
    const review = reviews.find(entry => entry.member === 'pi' && entry.key === key);
    if (mode !== 'perfect' && mode !== 'public') assert(review, `缺少 ${key} 的审核`);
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
  const { scores, cases } = loadBatch();
  const scenarios = [replay(scores, 'perfect'), replay(scores, 'public')];
  const reviews = {}, partialReviews = {};
  for (const reviewer of ['pi', 'dsh', ...Object.keys(additionalModels)]) {
    const rows = [];
    for (const { id, member, key, hiddenPassed } of cases) {
      const record = loadReview(reviewer, id);
      if (!record) continue;
      rows.push({ id, member, key, hiddenPassed, reject: verdict(record.answer) === '退回',
        matchesFailure: record.matchesFailure, usd: record.usd, reference: record.reference, source: record.source });
    }
    if (rows.length !== cases.length) {
      const missing = cases.filter(entry => !rows.some(row => row.id === entry.id)).map(entry => entry.id);
      const usd = rows.reduce((total, row) => total + row.usd, 0);
      partialReviews[reviewer] = { rows, missing, usd };
      console.log(reviewer, `已完成 ${rows.length}/${cases.length}，不计整轮成绩`, { usd, missing });
      continue;
    }
    const totals = summarize(rows);
    reviews[reviewer] = { ...totals, rows };
    console.log(reviewer, totals);
    scenarios.push(replay(scores, reviewer, rows));
  }
  if (!process.argv.includes('--dry-run')) save(join(output, 'summary.json'), { scenarios, reviews, partialReviews });
  console.table(scenarios);
}

if (import.meta.main) score();
