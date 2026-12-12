import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { readJson } from "../common.mjs";
import { trialCards } from "../trial.mjs";
import { checkReview } from "../trials/check-review.mjs";

test("六份独立报告合入后才汇总，每张卡只允许一份文件", async () => {
  const cards = trialCards(await readJson(new URL("../trials/self-review.json", import.meta.url)));
  assert.equal(cards.length, 7);
  const topics = cards.slice(0, 6);
  assert.ok(topics.every((card) => !card.dependsOn.length && !card.critical));
  assert.deepEqual(cards.at(-1).dependsOn, topics.map((card) => card.title));
  assert.equal(cards.at(-1).critical, true);
  for (const card of cards) {
    assert.equal(card.timeoutMs, 2400000);
    assert.deepEqual(card.allowedPaths, [`review/${card.title}.md`]);
    assert.equal(card.acceptanceCommand, `node experiments/trials/check-review.mjs ${card.allowedPaths[0]}`);
  }
});

test("逐条检查仓库文件和行号，末尾换行不多算一行，汇总要求十条和来源", async (context) => {
  const root = await mkdtemp(path.join(tmpdir(), "keel-review-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, "code.js"), "one\r\ntwo\r\n");
  const check = async (location, count, summary = false, conclusion = "结论") => {
    const file = summary ? "summary.md" : "web-ux.md";
    const rows = Array.from({ length: count }, (_, index) => `中 | ${index ? "code.js:2" : location} | 现象${index} | 原因 | 改法${summary ? " | web-ux" : ""}`);
    await writeFile(path.join(root, file), `## ${conclusion}\n总评\n## 问题清单\n${rows.join("\n")}\n## 做得好的地方\n示例\n## 各报告之间的矛盾\n无`);
    return checkReview(file, root);
  };
  assert.equal(await check("code.js:1", 5), 5);
  assert.equal(await check("code.js:2", 10, true), 10);
  await assert.rejects(check("code.js:1", 9, true), /10/);
  await assert.rejects(check("code.js:1", 4), /5/);
  await assert.rejects(check("code.js:3", 5), /超过/);
  await assert.rejects(check("code.js:0", 5), /行号/);
  await assert.rejects(check("../code.js:1", 5), /相对/);
  await assert.rejects(check("missing.js:1", 5), /ENOENT/);
  await assert.rejects(check("code.js:2", 5, false, "其他"), /结论/);
});
