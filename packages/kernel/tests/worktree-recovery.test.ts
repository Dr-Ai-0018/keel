import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test, { type TestContext } from "node:test";
import { createKernel } from "../src/kernel.ts";
import { WorktreeService } from "../src/services/worktree.ts";

function runGit(cwd: string, args: string[]): string {
  const res = spawnSync("git", args, { cwd, encoding: "utf8", shell: false, windowsHide: true });
  if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr || res.stdout}`);
  return (res.stdout ?? "").trim();
}

function createRepo(t: TestContext, prefix = "keel-wt-recover-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  runGit(dir, ["init", "-b", "main"]);
  runGit(dir, ["config", "user.name", "Keel Test"]);
  runGit(dir, ["config", "user.email", "keel@example.com"]);
  fs.writeFileSync(path.join(dir, "README.md"), "# Demo\n", "utf8");
  runGit(dir, ["add", "."]);
  runGit(dir, ["commit", "-m", "init"]);
  t.after(() => {
    for (const folder of [dir, `${dir}-worktrees`]) {
      fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
  return dir;
}

function startKernel(t: TestContext, repo: string) {
  const kernel = createKernel({ dbPath: ":memory:", workspaceDir: repo }, { autoWake: false });
  t.after(() => kernel.close());
  kernel.worktree.updateConfig({ enabled: true });
  return kernel;
}

function task(kernel: ReturnType<typeof createKernel>) {
  return kernel.board.createItem({ zone: "tasks", kind: "task", title: "Edit", summary: "", author: "human-owner" });
}

const copyPath = (repo: string, itemId: string) => path.join(`${repo}-worktrees`, itemId);

test("a folder from another repository at the copy's place is not used as the task copy", async (t) => {
  const repo = createRepo(t);
  const kernel = startKernel(t, repo);
  const item = task(kernel);
  const other = copyPath(repo, item.id);
  fs.mkdirSync(other, { recursive: true });
  runGit(other, ["init", "-b", "main"]);
  fs.writeFileSync(path.join(other, "notes.txt"), "someone else's work\n");

  await assert.rejects(async () => kernel.worktree.ensureWorktree(item, repo), (error: Error & { code?: string }) =>
    error.code === "WORKTREE_MISMATCH" && error.message.includes(other));
  await assert.rejects(kernel.worktree.ensureWorktreeAsync(item, repo), /不是本仓库的工作副本/);
  assert.equal(fs.readFileSync(path.join(other, "notes.txt"), "utf8"), "someone else's work\n");
});

test("a copy of this repository on another branch is not reused, and an empty leftover folder is replaced", async (t) => {
  const repo = createRepo(t);
  const kernel = startKernel(t, repo);
  const wrong = task(kernel);
  runGit(repo, ["branch", "elsewhere"]);
  runGit(repo, ["worktree", "add", copyPath(repo, wrong.id), "elsewhere"]);
  await assert.rejects(kernel.worktree.ensureWorktreeAsync(wrong, repo), /分支 elsewhere 上/);
  await assert.rejects(async () => kernel.worktree.ensureWorktree(wrong, repo), /分支 elsewhere 上/);

  const empty = task(kernel);
  fs.mkdirSync(copyPath(repo, empty.id), { recursive: true });
  const info = await kernel.worktree.ensureWorktreeAsync(empty, repo);
  assert.equal(info?.created, true);
  assert.equal(runGit(info!.path, ["symbolic-ref", "--short", "HEAD"]), `keel/${empty.id}`);
});

for (const mode of ["direct", "run start"] as const) {
  test(`re-adding a copy for an existing branch keeps the branch it started from (${mode})`, async (t) => {
    const repo = createRepo(t);
    const kernel = startKernel(t, repo);
    const item = task(kernel);
    const first = (await kernel.worktree.ensureWorktree(item, repo))!;
    assert.equal(first.targetBranch, "main");
    // The copy's folder is gone but its branch remains, and the main checkout is now on another branch.
    runGit(repo, ["worktree", "remove", "--force", first.path]);
    runGit(repo, ["checkout", "-b", "release"]);

    const restarted = new WorktreeService(kernel.board, { enabled: true });
    const again = mode === "direct" ? (await restarted.ensureWorktree(item, repo))! : (await restarted.ensureWorktreeAsync(item, repo))!;
    assert.equal(again.created, true);
    assert.equal(again.targetBranch, "main");
    assert.equal(kernel.board.latestItemEvent(item.id, "worktree.created")?.payload.baseBranch, "main");
  });
}

test("main checkout changes set aside by an interrupted merge are put back on the next start", (t) => {
  const repo = createRepo(t);
  fs.writeFileSync(path.join(repo, "README.md"), "# Demo\nlocal edit\n");
  fs.writeFileSync(path.join(repo, "draft.txt"), "untracked draft\n");
  runGit(repo, ["stash", "push", "--include-untracked", "-m", "keel: 合并 task_gone 前暂存主目录改动"]);
  assert.equal(fs.existsSync(path.join(repo, "draft.txt")), false);

  const kernel = startKernel(t, repo);
  assert.equal(fs.readFileSync(path.join(repo, "README.md"), "utf8").replace(/\r\n/g, "\n"), "# Demo\nlocal edit\n");
  assert.equal(fs.readFileSync(path.join(repo, "draft.txt"), "utf8").replace(/\r\n/g, "\n"), "untracked draft\n");
  assert.equal(runGit(repo, ["stash", "list"]), "");
  const note = kernel.board.listEvents().find((event) => event.kind === "highlight.flagged");
  assert.match(String(note?.payload.note), /已放回主目录/);
});

test("set-aside changes stay in the stash with their location noted when the main checkout has new edits", (t) => {
  const repo = createRepo(t);
  fs.writeFileSync(path.join(repo, "README.md"), "# Demo\nlocal edit\n");
  runGit(repo, ["stash", "push", "--include-untracked", "-m", "keel: 合并 task_gone 前暂存主目录改动"]);
  const hash = runGit(repo, ["rev-parse", "refs/stash"]);
  fs.writeFileSync(path.join(repo, "newer.txt"), "edited after the merge\n");

  const kernel = startKernel(t, repo);
  assert.equal(runGit(repo, ["rev-parse", "refs/stash"]), hash);
  assert.equal(fs.readFileSync(path.join(repo, "newer.txt"), "utf8"), "edited after the merge\n");
  const note = String(kernel.board.listEvents().find((event) => event.kind === "highlight.flagged")?.payload.note);
  assert.match(note, /stash@\{0\}/);
  assert.ok(note.includes(hash));
});

test("throwaway check copies left by a crash are removed on the next start", async (t) => {
  const repo = createRepo(t);
  const first = createKernel({ dbPath: ":memory:", workspaceDir: repo }, { autoWake: false });
  first.worktree.updateConfig({ enabled: true });
  const scratch = await first.worktree.createScratchWorktree(repo, "check-task");
  assert.ok(scratch && fs.existsSync(scratch.path));
  first.close();

  startKernel(t, repo);
  assert.equal(fs.existsSync(scratch!.path), false);
  assert.ok(!runGit(repo, ["worktree", "list"]).includes("_scratch"));
});
