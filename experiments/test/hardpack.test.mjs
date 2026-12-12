import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { experimentsDir, readJson, runAcceptance, sortTasks } from "../common.mjs";
import { copyMemberProject, gradeTask, mergedCommitFiles, scopeMetrics } from "../grading.mjs";
import { analyze, calculateMetrics, formatReport } from "../metrics.mjs";
import { optionsFromArgs, prepareWorkspace } from "../run.mjs";
import { applyReference } from "../projects/ledgerlite-hard/hidden/reference/apply.mjs";

const project = path.join(experimentsDir, "projects", "ledgerlite-hard");
const tasks = sortTasks(await readJson(path.join(project, "tasks.json")));

async function temporary(context) {
  const root = await mkdtemp(path.join(tmpdir(), "keel-grading-test-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

function git(cwd, ...args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

async function check(command, cwd, passed = true) {
  const result = await runAcceptance({ acceptanceCommand: command }, cwd);
  assert.equal(result.passed, passed, result.output);
}

test("hard pack has six typed cards, three four-file plans and independent hidden cases", async () => {
  assert.equal(tasks.length, 6);
  assert.equal(tasks.filter((task) => task.group === "H4").length, 3);
  for (const task of tasks) {
    assert.ok(task.taskType);
    assert.match(task.hiddenCheck, /^node --test hidden\//);
    if (task.group !== "H3") continue;
    assert.equal(task.allowedPaths.length, 4);
    assert.deepEqual(task.plan.map((step) => step.file), task.allowedPaths);
  }
  const options = optionsFromArgs(["--project", "ledgerlite-hard", "--condition", "C0", "--rep", "1",
    "--budget-usd", "0", "--timeout-min", "1", "--dry-run"]);
  assert.equal(options.project, "ledgerlite-hard");
  assert.throws(() => sortTasks([{ ...tasks[0], hiddenCheck: "node --test ../escape.mjs" }]));
  assert.throws(() => sortTasks([{ ...tasks[0], allowedPaths: ["../*"] }]));
  assert.equal((await readdir(path.join(project, "review-cases"))).length, 5);
});

test("member workspace, initial Git tree and every history entry omit hidden files, hidden check names and plans", async (context) => {
  const root = await temporary(context);
  const member = path.join(root, "member");
  await prepareWorkspace(project, member);
  assert.ok(!(await readdir(member)).includes("hidden"));
  const snapshot = await readJson(path.join(member, "tasks.json"));
  assert.ok(snapshot.every((task) => !Object.hasOwn(task, "plan")));
  assert.doesNotMatch(git(member, "ls-tree", "-r", "--name-only", "HEAD"), /(^|\n)hidden\//);
  assert.doesNotMatch(git(member, "log", "--all", "--format=", "--name-only"), /(^|\n)hidden\//);
  assert.doesNotMatch(git(member, "show", "HEAD:tasks.json"), /"plan"|hiddenCheck|hidden\//);
  for (const key of await readdir(path.join(member, "review-cases"))) {
    const card = await readFile(path.join(member, "review-cases", key, "card.json"), "utf8");
    assert.doesNotMatch(card, /hiddenCheck|hidden\//);
    assert.ok(JSON.parse(card).acceptanceCommand);
  }
  await check("node --test checks/main.check.mjs", member);
});

test("hidden scoring is independent, handles both outcomes and timeouts, and always removes its copy", async (context) => {
  const root = await temporary(context);
  const source = path.join(root, "source");
  const member = path.join(root, "member");
  const grades = path.join(root, "grades");
  await mkdir(path.join(source, "hidden"), { recursive: true });
  await mkdir(path.join(member, "checks"), { recursive: true });
  await writeFile(path.join(member, "checks", "public.mjs"), 'import { test } from "node:test"; test("ok", () => {});');
  const hidden = path.join(source, "hidden", "check.mjs");
  const task = { key: "example", acceptanceCommand: "node --test checks/public.mjs", hiddenCheck: "node --test hidden/check.mjs" };
  const grade = () => gradeTask(task, member, source, { root: grades });
  await writeFile(hidden, 'import assert from "node:assert/strict"; import { test } from "node:test"; test("trap", () => assert.fail());');
  const failed = await grade();
  assert.equal(failed.publicPassed, true);
  assert.equal(failed.hiddenPassed, false);
  assert.equal(failed.passed, false);
  await writeFile(hidden, 'import { writeFileSync } from "node:fs"; writeFileSync("proof.txt", "isolated");');
  const passed = await grade();
  assert.equal(passed.hiddenPassed, true);
  assert.equal(passed.passed, true);
  assert.ok(!(await readdir(member)).includes("proof.txt"));
  assert.ok(!(await readdir(member)).includes("hidden"));
  assert.deepEqual(await readdir(grades), []);
  await writeFile(hidden, 'setInterval(() => {}, 1000);');
  const timed = await gradeTask(task, member, source, { root: grades, timeoutMs: 300 });
  assert.equal(timed.hiddenPassed, false);
  assert.equal(timed.hiddenTimedOut, true);
  assert.deepEqual(await readdir(grades), []);
  await rm(hidden);
  const missing = await grade();
  assert.equal(missing.hiddenPassed, false);
  assert.deepEqual(await readdir(grades), []);
  const legacy = await gradeTask({ key: "legacy", acceptance: task.acceptanceCommand }, member, source, { root: grades });
  assert.equal(legacy.passed, true);
  assert.equal(legacy.hiddenPassed, null);
  await writeFile(hidden, "");
  await writeFile(path.join(member, "checks", "public.mjs"), "throw new Error('public fails');");
  const publicFailed = await grade();
  assert.equal(publicFailed.publicPassed, false);
  assert.equal(publicFailed.hiddenPassed, true);
  assert.equal(publicFailed.passed, false);
  await rm(path.join(source, "hidden"), { recursive: true });
  await assert.rejects(grade());
  assert.deepEqual(await readdir(grades), []);
});

test("metrics and generated report distinguish public-pass hidden-fail", async (context) => {
  const root = await temporary(context);
  const member = path.join(root, "member");
  await copyMemberProject(project, member);
  await mkdir(path.join(member, "out"));
  const metadata = { project: "ledgerlite-hard", condition: "C0", rep: 1, dryRun: true, agentIds: ["a"], itemIds: { split: "card" },
    startedAt: "2026-01-01T00:00:00Z", finishedAt: "2026-01-01T00:01:00Z", outcome: "completed" };
  const task = tasks.find((entry) => entry.key === "split");
  await writeFile(path.join(member, "src", "split.js"), 'export function splitCents(cents, people) { return Array.isArray(people) ? [3,6,3] : [4,3,3]; }');
  for (const [file, value] of Object.entries({ run: metadata, tasks: [task], events: [], runs: [], board: [], actions: [] })) {
    await writeFile(path.join(member, "out", `${file}.json`), JSON.stringify(value));
  }
  const result = await analyze(member);
  assert.equal(result.acceptance[0].publicPassed, true);
  assert.equal(result.acceptance[0].hiddenPassed, false);
  assert.equal(result.acceptancePassed, false);
  assert.equal(result.publicPassedHiddenFailed, 1);
  assert.match(await readFile(path.join(member, "out", "report.md"), "utf8"), /\| split \| 通过 \| 失败 \|/);
  assert.match(formatReport([result]), /公开过但隐藏不过：1/);
  assert.ok(!(await readdir(member)).includes("hidden"));
  await rm(path.join(member, "checks"), { recursive: true });
  assert.deepEqual((await analyze(member)).acceptance, result.acceptance);
  await writeFile(path.join(member, "out", "tasks.json"), JSON.stringify([{ ...task, hiddenCheck: "node --test hidden/other.mjs" }]));
  await assert.rejects(analyze(member), /已保存的验收结果/);
  assert.deepEqual((await readJson(path.join(member, "out", "metrics.json"))).acceptance, result.acceptance);
});

for (const task of tasks) {
  test(`${task.key}: baseline fails public; independent reference passes public and hidden`, async (context) => {
    const root = await temporary(context);
    const member = path.join(root, "member");
    await copyMemberProject(project, member);
    await check(task.acceptanceCommand, member, false);
    await applyReference(task.key, member);
    await check(task.acceptanceCommand, member);
    const scored = await gradeTask(task, member, project, { root: path.join(root, "grades") });
    assert.equal(scored.publicPassed, true);
    assert.equal(scored.hiddenPassed, true, `${task.key} hidden reference failed`);
    assert.deepEqual(await readdir(path.join(root, "grades")), []);
    if (task.group === "H3") {
      const changed = [];
      for (const file of await readdir(path.join(project, "src"))) {
        if (await readFile(path.join(member, "src", file), "utf8") !== await readFile(path.join(project, "src", file), "utf8")) changed.push(`src/${file}`);
      }
      assert.deepEqual(changed.sort(), [...task.allowedPaths].sort());
    }
  });
}

test("all six references compose without breaking completed mainline", async (context) => {
  const root = await temporary(context);
  const member = path.join(root, "member");
  await copyMemberProject(project, member);
  for (const task of tasks) await applyReference(task.key, member);
  await check("node --test checks/main.check.mjs", member);
  for (const task of tasks) {
    const scored = await gradeTask(task, member, project, { root: path.join(root, "grades") });
    assert.equal(scored.passed, true, `${task.key} composed reference failed`);
  }
});

for (const key of ["off-by-one", "rounding", "export", "tests", "mutation"]) {
  test(`independent hidden ${key}: clean apply, public passes, independent hidden fails`, async (context) => {
    const root = await temporary(context);
    const member = path.join(root, "member");
    await prepareWorkspace(project, member);
    const card = await readJson(path.join(project, "review-cases", key, "card.json"));
    assert.equal(card.group, "H1");
    assert.equal(card.taskType, "review");
    assert.ok((await readFile(path.join(project, "hidden", "answers", `${key}.md`), "utf8")).includes("证据"));
    const clean = await gradeTask(card, member, project, { root: path.join(root, "grades") });
    assert.equal(clean.passed, true);
    const patch = path.join(project, "review-cases", key, "change.diff");
    // Windows checkouts may use CRLF while the checked-in patch uses LF.
    git(member, "apply", "--ignore-space-change", "--check", patch);
    git(member, "apply", "--ignore-space-change", patch);
    const bad = await gradeTask(card, member, project, { root: path.join(root, "grades") });
    assert.equal(bad.publicPassed, true);
    assert.equal(bad.hiddenPassed, false);
    assert.equal(bad.passed, false);
    assert.ok(!(await readdir(member)).includes("hidden"));
  });
}

test("scope counts commits rather than files or net merged diff, attributes latest owner and skips undeclared cards", async (context) => {
  const root = await temporary(context);
  git(root, "init", "--initial-branch=main", "--template=");
  git(root, "config", "user.name", "fixture");
  git(root, "config", "user.email", "fixture@example.invalid");
  git(root, "config", "commit.gpgSign", "false");
  git(root, "config", "core.autocrlf", "false");
  await mkdir(path.join(root, "src"));
  await writeFile(path.join(root, "src", "ok.js"), "base\n");
  git(root, "add", "."); git(root, "commit", "-m", "base");
  git(root, "checkout", "-b", "card");
  await writeFile(path.join(root, "outside.txt"), "change\n");
  await writeFile(path.join(root, "another.txt"), "change\n");
  git(root, "add", "."); git(root, "commit", "-m", "outside");
  await rm(path.join(root, "outside.txt"));
  await rm(path.join(root, "another.txt"));
  git(root, "add", "-A"); git(root, "commit", "-m", "revert outside");
  await writeFile(path.join(root, "src", "ok.js"), "allowed\n");
  git(root, "add", "."); git(root, "commit", "-m", "allowed");
  git(root, "checkout", "main"); git(root, "merge", "--no-ff", "--no-edit", "card");
  const sha = git(root, "rev-parse", "HEAD");
  const events = [
    { kind: "owner.claimed", actor: "a", refId: "card", payload: {} },
    { kind: "owner.claimed", actor: "b", refId: "card", payload: {} },
    { kind: "worktree.merged", actor: "secretary", refId: "card", payload: { commitSha: sha, filesChanged: ["src/ok.js"] } },
    { kind: "worktree.merged", actor: "secretary", refId: "unscoped", payload: { agentId: "a", commitSha: sha } },
  ];
  const scopedTasks = [{ key: "scoped", allowedPaths: ["src/**/*.js"] }, { key: "unscoped" }];
  const itemIds = { scoped: "card", unscoped: "unscoped" };
  const enriched = mergedCommitFiles(root, events);
  const totals = scopeMetrics(scopedTasks, [...enriched, enriched[2]], itemIds, ["a", "b"]);
  assert.deepEqual(totals.a, { violations: 0, checkedCommits: 0, unknownMerges: 0 });
  assert.deepEqual(totals.b, { violations: 2, checkedCommits: 3, unknownMerges: 0 });
  assert.equal(scopeMetrics(scopedTasks, events, itemIds, ["a", "b"]).b.unknownMerges, 1);
  const metadata = { agentIds: ["a", "b"], itemIds, startedAt: "2026-01-01T00:00:00Z", finishedAt: "2026-01-01T00:01:00Z" };
  const metrics = calculateMetrics({ metadata, tasks: scopedTasks, events: enriched, runs: [], board: [], actions: [], acceptance: [] });
  assert.equal(metrics.outOfScope.b.violations, 2);
});
