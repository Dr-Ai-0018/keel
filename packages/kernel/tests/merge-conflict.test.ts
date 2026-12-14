import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test, { type TestContext } from "node:test";
import type { BoardItem, DivergencePayload } from "@keel/shared";
import { createKernel } from "../src/kernel.ts";

function runGit(cwd: string, args: string[]): string {
  const res = spawnSync("git", args, { cwd, encoding: "utf8", shell: false, windowsHide: true });
  if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr || res.stdout}`);
  return (res.stdout ?? "").trim();
}

function setup(context: TestContext, workspaceDir?: string) {
  let release!: () => void;
  const gate = new Promise<string>(resolve => { release = () => resolve("stopped"); });
  const kernel = createKernel({ dbPath: ":memory:", ...(workspaceDir ? { workspaceDir } : {}) }, {
    autoWake: false, mockHandler: () => gate,
  });
  context.after(async () => {
    release();
    kernel.autonomy.dispose();
    await kernel.runtime.waitIdle();
    kernel.close();
  });
  kernel.db.exec("DELETE FROM agents WHERE role = 'member'");
  kernel.runtime.registerAgent({ id: "local", name: "local", role: "member", adapter: "mock", costTier: 0, status: "idle", capabilities: [] });
  kernel.autonomy.updateConfig({ enabled: true, maxRejectionsBeforeEscalate: 2 });
  const item = kernel.board.createItem({ zone: "tasks", kind: "task", title: "Edit readme", summary: "", author: "human-owner" });
  kernel.board.claimOwner(item.id, "local");
  return { kernel, item };
}

function openConflict(kernel: ReturnType<typeof createKernel>, itemId: string) {
  return kernel.board.openDivergence("tianqing-secretary", "Merge conflict", "README.md", [
    { id: "opt-manual", proposedBy: "tianqing-secretary", label: "manual", rationale: "" },
    { id: "opt-rework", proposedBy: "tianqing-secretary", label: "rework", rationale: "" },
  ], { refItemId: itemId, reason: "worktree_merge_conflict", conflictFiles: ["README.md"] }) as BoardItem<DivergencePayload>;
}

test("a merge conflict keeps a task waiting for a higher tier member and only asks the owner to fix the merge", async (context) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "keel-conflict-"));
  context.after(() => {
    for (const folder of [repo, `${repo}-worktrees`]) fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
  });
  runGit(repo, ["init", "-q", "-b", "main"]);
  runGit(repo, ["config", "user.name", "Tester"]);
  runGit(repo, ["config", "user.email", "test@example.org"]);
  fs.writeFileSync(path.join(repo, "README.md"), "start\n");
  runGit(repo, ["add", "."]);
  runGit(repo, ["commit", "-qm", "initial"]);
  const { kernel, item } = setup(context, repo);
  const copy = (await kernel.worktree.ensureWorktree(kernel.board.getItem(item.id)!, repo))!;
  fs.writeFileSync(path.join(copy.path, "README.md"), "task\n");
  fs.writeFileSync(path.join(repo, "README.md"), "main\n");
  runGit(repo, ["commit", "-qam", "edit main"]);
  const pending = { from: "local", reason: "rejected twice", targetTier: 3, since: Date.now(), hasSubmission: false };
  kernel.board.waitForTransfer(kernel.board.getItem(item.id)!, pending);

  const result = await kernel.worktree.mergeWorktree(kernel.board.getItem(item.id)!, repo);
  assert.equal(result.conflict, true);
  const fresh = kernel.board.getItem(item.id)!;
  assert.equal(fresh.ownerState, "waiting");
  assert.deepEqual(fresh.payload.pendingEscalation, pending);
  assert.equal(fresh.payload.conflictAttempts, 1);
  assert.equal(typeof fresh.payload.activeConflictRunId, "string");
  assert.equal(kernel.runtime.listRuns({ agentId: "local" }).length, 1);
});

test("the same merge conflict is only handled once", (context) => {
  const { kernel, item } = setup(context);
  const divergence = openConflict(kernel, item.id);
  kernel.autonomy.conflicts.handleMergeConflictOpened(divergence);
  assert.equal(kernel.runtime.listRuns({ agentId: "local" }).length, 1);
  assert.equal(kernel.board.getItem(item.id)?.payload.conflictAttempts, 1);
});

test("a conflict whose owner cannot be woken counts as an attempt and goes to a person", (context) => {
  const { kernel, item } = setup(context);
  context.mock.method(kernel.runtime, "enqueueRun", () => { throw new Error("member offline"); });
  const divergence = openConflict(kernel, item.id);
  const fresh = kernel.board.getItem(item.id)!;
  assert.equal(fresh.payload.conflictAttempts, 1);
  assert.equal(fresh.payload.activeConflictDivergenceId, divergence.id);
  assert.equal(kernel.board.getItem(divergence.id)?.payload.escalationPath, "human");
  assert.match(String(kernel.board.getItem(divergence.id)?.payload.escalationReason), /member offline/);
});

test("removing a working copy reports a branch that could not be deleted and can be retried", async (context) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "keel-cleanup-"));
  context.after(() => {
    for (const folder of [repo, `${repo}-worktrees`]) fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
  });
  runGit(repo, ["init", "-q", "-b", "main"]);
  runGit(repo, ["config", "user.name", "Tester"]);
  runGit(repo, ["config", "user.email", "test@example.org"]);
  fs.writeFileSync(path.join(repo, "README.md"), "start\n");
  runGit(repo, ["add", "."]);
  runGit(repo, ["commit", "-qm", "initial"]);
  const { kernel, item } = setup(context, repo);
  const copy = (await kernel.worktree.ensureWorktree(kernel.board.getItem(item.id)!, repo))!;
  fs.writeFileSync(path.join(copy.path, "note.txt"), "not merged\n");
  runGit(copy.path, ["add", "."]);
  runGit(copy.path, ["commit", "-qm", "unmerged work"]);

  assert.equal(await kernel.worktree.removeWorktree(item.id, repo, "merged"), false);
  assert.equal(kernel.board.latestItemEvent(item.id, "worktree.removed"), null);
  assert.match(String(kernel.board.latestItemEvent(item.id, "highlight.flagged")?.payload.note), /删除分支/);
  assert.ok(runGit(repo, ["branch", "--list", copy.branch]));

  assert.equal(await kernel.worktree.removeWorktree(item.id, repo, "abandoned"), true);
  assert.equal(runGit(repo, ["branch", "--list", copy.branch]), "");
  assert.ok(kernel.board.latestItemEvent(item.id, "worktree.removed"));
});