import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { localProcessEnv, readJson, writeJson } from "../common.mjs";
import { readyCards, runTrial, trialCards, trialOptions } from "../trial.mjs";
import { activeRuns } from "../run.mjs";
import { humanRequests, trialReport } from "../trial-report.mjs";

const first = { id: "first", title: "第一份", summary: "检查依赖", timeoutMs: 30000, allowedPaths: ["notes.md"],
  acceptanceCommand: "node missing.mjs", critical: false, dependsOn: [] };
const last = { ...first, id: "last", title: "汇总", critical: true, dependsOn: [first.title] };

test("按标题或编号解析依赖，拒绝名称歧义、循环和越界路径", () => {
  assert.deepEqual(trialCards([last, first]).map((task) => task.dependsOn), [[], ["first"]]);
  assert.throws(() => trialCards([{ ...first, dependsOn: ["last"] }, last]), /循环/);
  assert.throws(() => trialCards([first, { ...last, title: first.id }]), /重复/);
  assert.throws(() => trialCards([last]), /不存在/);
  assert.throws(() => trialCards([{ ...first, allowedPaths: ["../bad"] }]));
});

test("任务已合入而作者和审核还未返回用量时不开放下一张卡", () => {
  const tasks = trialCards([first, last]);
  const ids = { first: "a", last: "b" };
  const items = new Map([["a", { status: "resolved" }], ["b", { status: "active" }]]);
  const events = ["author", "reviewer"].map((runId) => ({ refId: "a", kind: "run.started", payload: { runId } }));
  for (const runId of ["reviewer", "author"]) {
    assert.deepEqual(readyCards(tasks, ids, items, activeRuns(events)), []);
    events.push({ refId: "a", kind: "run.finished", payload: { runId } });
  }
  assert.deepEqual(readyCards(tasks, ids, items, activeRuns(events)), [tasks[1]]);
});

test("模拟试用从低档开始，两次退回后转手，合入后再开放汇总", { timeout: 60000 }, async (context) => {
  const temp = await mkdtemp(path.join(tmpdir(), "keel-trial-"));
  context.after(() => rm(temp, { recursive: true, force: true }));
  const file = path.join(temp, "cards.json");
  await writeJson(file, [last, first]);
  const repo = path.join(temp, "source");
  const git = (...args) => execFileSync("git", args, { windowsHide: true, env: localProcessEnv() });
  git("init", "--quiet", "--template=", repo);
  git("-C", repo, "-c", "commit.gpgSign=false", "commit", "--allow-empty", "-m", "初始化");
  const options = trialOptions(["--repo", repo, "--cards", file, "--agents", "codex-member,dsh-member,pi-member,claude-member",
    "--budget-usd", "0", "--timeout-min", "0.6", "--dry-run"]);
  const { dir, metadata } = await runTrial({ ...options, mockTransfer: "first" }, temp);
  const report = await readFile(path.join(dir, "out", "report.md"), "utf8");
  assert.equal(metadata.outcome, "completed", report);
  const events = await readJson(path.join(dir, "out", "events.json"));
  const history = events.filter((event) => event.refId === metadata.itemIds.first);
  assert.equal(history.find(({ kind }) => kind === "owner.claimed").payload.owner, "pi-member");
  assert.equal(history.find(({ kind }) => kind === "task.escalated").payload.to, "codex-member");
  const approval = history.find((event) => event.kind === "item.reviewed" && event.payload.verdict === "approve");
  assert.ok(events.find((event) => event.refId === metadata.itemIds.last && event.kind === "owner.claimed").seq > approval.seq);
  for (const field of ["pi-member → codex-member", "退回 2 次", "模拟退回", "通过 2/2", "总耗时", "总花费", "需要用户出面 0 次"]) {
    assert.ok(report.includes(field), field);
  }
});

test("待转手不算请人处理，人工决定和审核花费计入原卡", () => {
  const item = { id: "card", status: "active", payload: { pendingEscalation: {} } };
  const events = [{ kind: "task.blocked", refId: item.id, payload: { reason: "等待" } }];
  assert.deepEqual(humanRequests(item, [], events), []);
  const board = [item, { zone: "divergences", status: "active", payload: { refItemId: item.id }, title: "请决定" }];
  const metadata = { agentIds: [], itemIds: { first: item.id }, startedAt: "2026-12-12", finishedAt: "2026-12-13" };
  const runs = [{ itemId: item.id, purpose: "review", runId: "check", state: "finished", usage: { totalCostUsd: 0.05 } }];
  const report = trialReport({ metadata, tasks: trialCards([first]), board, events, runs });
  assert.match(report, /需要用户出面 1 次/);
  assert.match(report, /花费：\$0\.050000/);
});
