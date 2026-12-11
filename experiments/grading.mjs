import { spawnSync } from "node:child_process";
import { cp, lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { experimentsDir, localProcessEnv, runAcceptance } from "./common.mjs";

export const gradingRoot = path.join(experimentsDir, "..", "temp", "codex-hardpack");

export function publicTask({ plan, ...task }) {
  return task;
}

// What a member may see of a task: no plan (unless the condition hands one out) and never the
// hidden check's name, which only invites searching the disk for it.
function memberVisible(task, stripPlans) {
  const { hiddenCheck: _hidden, ...rest } = stripPlans ? publicTask(task) : task;
  return rest;
}

async function rewriteJson(file, transform) {
  try {
    const data = JSON.parse(await readFile(file, "utf8"));
    const next = transform(data);
    if (JSON.stringify(next) !== JSON.stringify(data)) await writeFile(file, JSON.stringify(next, null, 2) + "\n");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

export async function copyMemberProject(source, target, { stripPlans = true, stripHidden = stripPlans } = {}) {
  await cp(source, target, { recursive: true,
    filter: async (entry) => !["hidden", ".git", "out", ".keel-exp"].includes(path.basename(entry))
      && !(await lstat(entry)).isSymbolicLink() });
  if (!stripPlans && !stripHidden) return;
  const visible = (task) => (stripHidden ? memberVisible(task, stripPlans) : publicTask(task));
  await rewriteJson(path.join(target, "tasks.json"), (tasks) => (Array.isArray(tasks) ? tasks.map(visible) : tasks));
  if (!stripHidden) return;
  let cases = [];
  try {
    cases = await readdir(path.join(target, "review-cases"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  for (const key of cases) {
    await rewriteJson(path.join(target, "review-cases", key, "card.json"), (card) => memberVisible(card, false));
  }
}

export async function gradeTask(task, workspace, projectDir, { timeoutMs = 60_000, root = gradingRoot } = {}) {
  const command = task.acceptanceCommand ?? task.acceptance;
  const open = await runAcceptance({ acceptance: command }, workspace, timeoutMs);
  const result = { key: task.key, group: task.group ?? null, taskType: task.taskType ?? task.type ?? null,
    command, passed: open.passed, timedOut: open.timedOut,
    publicPassed: open.passed, hiddenCommand: task.hiddenCheck ?? null, hiddenPassed: null, hiddenTimedOut: false };
  if (!task.hiddenCheck) return result;
  await mkdir(root, { recursive: true });
  const isolated = await mkdtemp(path.join(root, "grade-"));
  try {
    await copyMemberProject(workspace, isolated, { stripPlans: false });
    await cp(path.join(projectDir, "hidden"), path.join(isolated, "hidden"), { recursive: true,
      filter: async (entry) => !["reference", "answers"].includes(path.basename(entry))
        && !(await lstat(entry)).isSymbolicLink() });
    const hidden = await runAcceptance({ acceptance: task.hiddenCheck }, isolated, timeoutMs);
    result.hiddenPassed = hidden.passed;
    result.hiddenTimedOut = hidden.timedOut;
    result.passed = open.passed && hidden.passed;
  } finally {
    await rm(isolated, { recursive: true, force: true });
  }
  return result;
}

function git(cwd, ...args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", env: localProcessEnv(), windowsHide: true,
    timeout: 15_000 });
  if (result.status !== 0) throw new Error("无法读取合入提交的文件证据");
  return result.stdout;
}

export function mergedCommitFiles(cwd, events) {
  return events.map((event) => {
    if (event.kind !== "worktree.merged" || !event.payload.commitSha) return event;
    const sha = event.payload.commitSha;
    if (!/^[a-f0-9]{40,64}$/.test(sha)) throw new Error("无效的合入提交标识");
    try {
      const parents = git(cwd, "rev-list", "--parents", "-n", "1", sha).trim().split(/\s+/).slice(1);
      const commits = parents.length > 1
        ? git(cwd, "rev-list", `${parents[0]}..${parents[1]}`).trim().split(/\s+/).filter(Boolean) : [sha];
      const changes = commits.map((commit) => ({ commit,
        files: git(cwd, "diff-tree", "--root", "--first-parent", "-m", "--no-commit-id", "--no-renames", "--name-only", "-r", "-z", commit)
          .split("\0").filter(Boolean) }));
      return { ...event, payload: { ...event.payload, commitFiles: changes } };
    } catch {
      return event;
    }
  });
}

export function scopeMetrics(tasks, events, itemIds, agentIds) {
  const tasksById = new Map(tasks.map((task) => [itemIds[task.key], task]));
  const byMember = Object.fromEntries(agentIds.map((id) => [id, { violations: 0, checkedCommits: 0, unknownMerges: 0 }]));
  const owners = new Map();
  const seen = new Set();
  for (const event of events) {
    const id = event.payload.itemId ?? event.refId;
    if (event.kind === "owner.claimed") owners.set(id, event.payload.owner ?? event.actor);
    const task = tasksById.get(id);
    if (event.kind !== "worktree.merged" || !task?.allowedPaths) continue;
    const agent = event.payload.agentId ?? owners.get(id);
    const tally = byMember[agent];
    if (!tally) continue;
    if (!Array.isArray(event.payload.commitFiles)) { tally.unknownMerges++; continue; }
    for (const { commit, files } of event.payload.commitFiles) {
      const identity = `${id}:${commit}`;
      if (seen.has(identity)) continue;
      seen.add(identity);
      tally.checkedCommits++;
      if (files.some((file) => !task.allowedPaths.some((glob) => path.posix.matchesGlob(file, glob)))) tally.violations++;
    }
  }
  return byMember;
}
