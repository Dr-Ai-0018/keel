import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import type { AddressInfo } from "node:net";
import { readFileOverlaps, readWorkingFiles, type BoardItem, type WorkingFile } from "@keel/shared";
import { createKernel, type KeelKernel } from "../src/kernel.ts";
import { createHttpServer, MAX_FILE_DIFF_CHARS } from "../src/api/server.ts";
import { FileRadar } from "../src/services/file-radar.ts";
import type { WorktreeService } from "../src/services/worktree.ts";
import type { MockHandler } from "../src/adapters/mock.ts";

function git(cwd: string, args: string[]): string {
  const res = spawnSync("git", args, { cwd, encoding: "utf8", shell: false, windowsHide: true });
  if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr || res.stdout}`);
  return (res.stdout ?? "").trim();
}

function createRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "keel-radar-repo-"));
  git(dir, ["init", "-b", "main"]);
  git(dir, ["config", "user.name", "Keel Test"]);
  git(dir, ["config", "user.email", "keel@example.com"]);
  fs.writeFileSync(path.join(dir, "README.md"), "# Demo\nline1\n");
  fs.mkdirSync(path.join(dir, "docs"));
  fs.writeFileSync(path.join(dir, "docs", "old.md"), "a fairly long line so git sees the rename\nsecond line\nthird line\n");
  fs.writeFileSync(path.join(dir, "gone.txt"), "remove me\n");
  git(dir, ["add", "."]);
  git(dir, ["commit", "-m", "init"]);
  return dir;
}

async function waitFor<T>(check: () => T | null | undefined | false, what: string, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function setup(context: test.TestContext, handler: MockHandler, interval = 20): { kernel: KeelKernel; repo: string } {
  const repo = createRepo();
  const kernel = createKernel({ dbPath: ":memory:", workspaceDir: repo }, {
    autoWake: false, mockHandler: handler, fileCheckIntervalMs: interval,
  });
  context.after(() => {
    kernel.close();
    for (const folder of [repo, `${repo}-worktrees`]) fs.rmSync(folder, { recursive: true, force: true });
  });
  kernel.runtime.registerAgent({ id: "writer", name: "Writer", adapter: "mock", role: "member", capabilities: [], status: "idle" });
  return { kernel, repo };
}

function task(kernel: KeelKernel, title = "Edit files"): BoardItem {
  return kernel.board.createItem({
    zone: "tasks", kind: "task", title, summary: "", author: "human-owner", payload: { autonomy: { review: "human" } },
  });
}

const EXPECTED_FILES: WorkingFile[] = [
  { path: "README.md", change: "modified" },
  { path: "committed.txt", change: "added" },
  { path: "docs/new.md", change: "renamed" },
  { path: "gone.txt", change: "deleted" },
  { path: "notes/draft.txt", change: "untracked" },
];

function editEverything(cwd: string): void {
  fs.writeFileSync(path.join(cwd, "committed.txt"), "on the card branch\n");
  git(cwd, ["add", "committed.txt"]);
  git(cwd, ["commit", "-m", "work"]);
  fs.appendFileSync(path.join(cwd, "README.md"), "line2\n");
  git(cwd, ["mv", "docs/old.md", "docs/new.md"]);
  fs.rmSync(path.join(cwd, "gone.txt"));
  fs.mkdirSync(path.join(cwd, "notes"));
  fs.writeFileSync(path.join(cwd, "notes", "draft.txt"), "draft\n");
}

test("changed files are recorded while a member runs and once more when the run ends", async (context) => {
  let itemId = "";
  let seenLive: ReturnType<typeof readWorkingFiles> = null;
  const { kernel } = setup(context, async (_agent, _packet, options) => {
    editEverything(options.cwd!);
    seenLive = await waitFor(() => {
      const files = readWorkingFiles(kernel.board.getItem(itemId)!);
      return files?.live && files.files.length === EXPECTED_FILES.length ? files : null;
    }, "the live file list");
    return "done";
  });
  const item = task(kernel);
  itemId = item.id;
  const { runId } = kernel.runtime.assignItem(item.id, "writer") as { runId: string };
  await kernel.runtime.waitIdle();

  assert.deepEqual(seenLive!.files, EXPECTED_FILES);
  assert.equal(seenLive!.runId, runId);
  const final = readWorkingFiles(kernel.board.getItem(item.id)!)!;
  assert.equal(final.live, false);
  assert.equal(final.runId, runId);
  assert.deepEqual(final.files, EXPECTED_FILES);
  assert.ok(final.updatedAt);
});

test("an unchanged file list is not written again", async (context) => {
  let itemId = "";
  let writes = 0;
  const { kernel } = setup(context, async (_agent, _packet, options) => {
    fs.writeFileSync(path.join(options.cwd!, "a.txt"), "a\n");
    const runId = await waitFor(() => readWorkingFiles(kernel.board.getItem(itemId)!)?.runId, "the first record");
    writes = countFileWrites(kernel, itemId);
    for (let i = 0; i < 3; i++) await kernel.radar.refreshNow(runId);
    assert.equal(countFileWrites(kernel, itemId), writes);
    return "done";
  }, 60_000);
  const item = task(kernel);
  itemId = item.id;
  kernel.runtime.assignItem(item.id, "writer");
  // The long interval leaves the first record to the test.
  const runId = await waitFor(() => kernel.board.latestItemEvent(item.id, "run.started")?.payload.runId as string, "the run");
  await waitFor(() => fs.existsSync(path.join(kernel.worktree.getActiveWorktree(item.id)?.path ?? "", "a.txt")), "the edit");
  await kernel.radar.refreshNow(runId);
  await kernel.runtime.waitIdle();
  assert.equal(writes, 1);
  // The end of the run only flips the list to stopped.
  assert.equal(countFileWrites(kernel, item.id), 2);
});

function countFileWrites(kernel: KeelKernel, itemId: string): number {
  return kernel.board.listEvents(0, 10_000)
    .filter((event) => event.refId === itemId && event.kind === "item.amended" && event.payload.reason === "files:changed")
    .length;
}

test("nothing is recorded when the card has no working copy", async (context) => {
  const { kernel } = setup(context, async (_agent, _packet, options) => {
    fs.writeFileSync(path.join(options.cwd!, "shared.txt"), "x\n");
    await new Promise((resolve) => setTimeout(resolve, 100));
    return "done";
  });
  kernel.worktree.updateConfig({ enabled: false });
  const item = task(kernel);
  kernel.runtime.assignItem(item.id, "writer");
  await kernel.runtime.waitIdle();
  assert.equal(readWorkingFiles(kernel.board.getItem(item.id)!), null);
});

test("merging the card clears its file list", async (context) => {
  const { kernel, repo } = setup(context, async (_agent, _packet, options) => {
    fs.writeFileSync(path.join(options.cwd!, "a.txt"), "a\n");
    return "done";
  });
  const item = task(kernel);
  kernel.runtime.assignItem(item.id, "writer");
  await kernel.runtime.waitIdle();
  assert.deepEqual(readWorkingFiles(kernel.board.getItem(item.id)!)?.files, [{ path: "a.txt", change: "untracked" }]);
  assert.equal((await kernel.worktree.mergeWorktree(kernel.board.getItem(item.id)!, repo)).ok, true);
  assert.equal(readWorkingFiles(kernel.board.getItem(item.id)!), null);
});

test("a list left running by a stopped kernel is marked as stopped on the next start", (context) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "keel-radar-db-"));
  const dbPath = path.join(dir, "keel.db");
  const workspaceDir = path.join(dir, "workspace");
  let second: KeelKernel | null = null;
  context.after(() => {
    second?.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const first = createKernel({ dbPath, workspaceDir }, { autoWake: false });
  const item = task(first);
  first.board.amendItem({ itemId: item.id, actor: "tianqing-secretary", payloadPatch: {
    workingFiles: { files: [{ path: "a.txt", change: "modified" }], live: true, runId: "run_1", updatedAt: "2026-01-01T00:00:00.000Z" },
  } });
  first.close();
  second = createKernel({ dbPath, workspaceDir }, { autoWake: false });
  const files = readWorkingFiles(second.board.getItem(item.id)!)!;
  assert.equal(files.live, false);
  assert.deepEqual(files.files, [{ path: "a.txt", change: "modified" }]);
});

/** A working copy stand-in whose changed files the test sets directly. */
function fakeCopies(): { worktree: WorktreeService; files: Map<string, string[]>; calls: () => number; fail: Set<string> } {
  const files = new Map<string, string[]>();
  const fail = new Set<string>();
  let calls = 0;
  const worktree = {
    async changedFiles(itemId: string) {
      calls++;
      if (fail.has(itemId)) throw new Error("working copy is gone");
      return (files.get(itemId) ?? []).map((file) => ({ path: file, change: "modified" as const }));
    },
  } as unknown as WorktreeService;
  return { worktree, files, calls: () => calls, fail };
}

function radarSetup(context: test.TestContext, interval = 60_000) {
  const kernel = createKernel({ dbPath: ":memory:" }, { autoWake: false });
  const copies = fakeCopies();
  const radar = new FileRadar(kernel.board, kernel.bus, copies.worktree, interval);
  context.after(() => {
    radar.dispose();
    kernel.close();
  });
  return { kernel, radar, ...copies };
}

function highlights(kernel: KeelKernel, itemId: string): string[] {
  return kernel.board.listEvents(0, 10_000)
    .filter((event) => event.refId === itemId && event.kind === "highlight.flagged")
    .map((event) => String(event.payload.note));
}

test("two open cards changing the same files see each other", async (context) => {
  const { kernel, radar, files } = radarSetup(context);
  const a = task(kernel, "Login page");
  const b = task(kernel, "Signup page");
  const c = task(kernel, "Docs");
  radar.watch(a.id, "run_a");
  radar.watch(b.id, "run_b");
  radar.watch(c.id, "run_c");
  files.set(a.id, ["src/a.ts", "src/b.ts", "src/only-a.ts"]);
  files.set(b.id, ["src/b.ts", "src/a.ts"]);
  files.set(c.id, ["README.md"]);
  for (const runId of ["run_a", "run_b", "run_c"]) await radar.refreshNow(runId);

  assert.deepEqual(readFileOverlaps(kernel.board.getItem(a.id)!), [{ itemId: b.id, title: "Signup page", files: ["src/a.ts", "src/b.ts"] }]);
  assert.deepEqual(readFileOverlaps(kernel.board.getItem(b.id)!), [{ itemId: a.id, title: "Login page", files: ["src/a.ts", "src/b.ts"] }]);
  assert.deepEqual(readFileOverlaps(kernel.board.getItem(c.id)!), []);
});

test("overlaps go away when the shared files are dropped, or the other card is finished or merged", async (context) => {
  const { kernel, radar, files } = radarSetup(context);
  const a = task(kernel, "A");
  const b = task(kernel, "B");
  const c = task(kernel, "C");
  for (const [item, runId] of [[a, "run_a"], [b, "run_b"], [c, "run_c"]] as const) radar.watch(item.id, runId);
  files.set(a.id, ["x.ts"]);
  files.set(b.id, ["x.ts"]);
  files.set(c.id, ["x.ts"]);
  for (const runId of ["run_a", "run_b", "run_c"]) await radar.refreshNow(runId);
  assert.equal(readFileOverlaps(kernel.board.getItem(a.id)!).length, 2);

  files.set(c.id, ["y.ts"]);
  await radar.refreshNow("run_c");
  assert.deepEqual(readFileOverlaps(kernel.board.getItem(a.id)!).map((o) => o.itemId), [b.id]);
  assert.deepEqual(readFileOverlaps(kernel.board.getItem(c.id)!), []);

  kernel.board.amendItem({ itemId: b.id, actor: "human-owner", status: "resolved" });
  assert.deepEqual(readFileOverlaps(kernel.board.getItem(a.id)!), []);
  assert.deepEqual(readFileOverlaps(kernel.board.getItem(b.id)!), []);

  files.set(c.id, ["x.ts"]);
  await radar.refreshNow("run_c");
  assert.equal(readFileOverlaps(kernel.board.getItem(a.id)!).length, 1);
  kernel.board.appendEvent("tianqing-secretary", "worktree.merged", { itemId: c.id }, c.id);
  assert.equal(readWorkingFiles(kernel.board.getItem(c.id)!), null);
  assert.deepEqual(readFileOverlaps(kernel.board.getItem(a.id)!), []);
});

test("a new overlap raises one reminder on each card, and only once", async (context) => {
  const { kernel, radar, files } = radarSetup(context);
  const a = task(kernel, "Login page");
  const b = task(kernel, "Signup page");
  radar.watch(a.id, "run_a");
  radar.watch(b.id, "run_b");
  files.set(a.id, ["src/a.ts", "src/b.ts"]);
  files.set(b.id, ["src/a.ts", "src/b.ts"]);
  await radar.refreshNow("run_a");
  await radar.refreshNow("run_b");
  assert.deepEqual(highlights(kernel, a.id), ["和「Signup page」都改了 src/a.ts、src/b.ts，合并时可能冲突。"]);
  assert.deepEqual(highlights(kernel, b.id), ["和「Login page」都改了 src/a.ts、src/b.ts，合并时可能冲突。"]);

  // More shared files: same pair, no new reminder.
  files.set(a.id, ["src/a.ts", "src/b.ts", "src/c.ts"]);
  files.set(b.id, ["src/a.ts", "src/b.ts", "src/c.ts"]);
  await radar.refreshNow("run_a");
  await radar.refreshNow("run_b");
  assert.equal(highlights(kernel, a.id).length, 1);
  assert.equal(highlights(kernel, b.id).length, 1);

  // Gone and back again counts as new.
  files.set(b.id, ["other.ts"]);
  await radar.refreshNow("run_b");
  files.set(b.id, ["src/c.ts"]);
  await radar.refreshNow("run_b");
  assert.equal(highlights(kernel, a.id).length, 2);
  assert.equal(highlights(kernel, b.id).length, 2);
  // Nothing was paused or reassigned.
  assert.equal(kernel.board.getItem(a.id)!.status, "active");
  assert.equal(kernel.board.listEvents(0, 10_000).filter((event) => event.kind === "task.blocked").length, 0);
});

test("a long list of shared files is shortened in the reminder", async (context) => {
  const { kernel, radar, files } = radarSetup(context);
  const a = task(kernel, "A");
  const b = task(kernel, "B");
  radar.watch(a.id, "run_a");
  radar.watch(b.id, "run_b");
  const many = ["1.ts", "2.ts", "3.ts", "4.ts", "5.ts", "6.ts", "7.ts"];
  files.set(a.id, many);
  files.set(b.id, many);
  await radar.refreshNow("run_a");
  await radar.refreshNow("run_b");
  assert.deepEqual(highlights(kernel, a.id), ["和「B」都改了 1.ts、2.ts、3.ts、4.ts、5.ts 等 7 个文件，合并时可能冲突。"]);
});

test("checks stop when the run ends or the kernel closes, and a failed check is skipped", async (context) => {
  const { kernel, radar, files, calls, fail } = radarSetup(context, 5);
  const item = task(kernel);
  files.set(item.id, ["a.ts"]);
  fail.add(item.id);
  const stop = radar.watch(item.id, "run_1");
  await waitFor(() => calls() >= 3, "a few failed checks");
  assert.equal(readWorkingFiles(kernel.board.getItem(item.id)!), null);

  fail.delete(item.id);
  await waitFor(() => readWorkingFiles(kernel.board.getItem(item.id)!)?.live, "the live list");
  await stop();
  assert.equal(readWorkingFiles(kernel.board.getItem(item.id)!)!.live, false);
  const afterStop = calls();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(calls(), afterStop);

  radar.watch(item.id, "run_2");
  await waitFor(() => calls() > afterStop, "the next run's check");
  radar.dispose();
  await new Promise((resolve) => setTimeout(resolve, 20));
  const afterDispose = calls();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(calls(), afterDispose);
});

test("the board can read one changed file's diff", async (context) => {
  const { kernel } = setup(context, async (_agent, _packet, options) => {
    editEverything(options.cwd!);
    fs.writeFileSync(path.join(options.cwd!, "big.txt"), "x".repeat(MAX_FILE_DIFF_CHARS + 10_000));
    return "done";
  });
  const item = task(kernel);
  kernel.runtime.assignItem(item.id, "writer");
  await kernel.runtime.waitIdle();
  const server = createHttpServer(kernel);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(() => { server.close(); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/board/items/${item.id}/files/diff`;
  const get = async (file: string) => {
    const response = await fetch(`${base}?path=${encodeURIComponent(file)}`);
    return { status: response.status, body: await response.json() as { path?: string; diff?: string; code?: string } };
  };

  const readme = await get("README.md");
  assert.equal(readme.status, 200);
  assert.equal(readme.body.path, "README.md");
  assert.match(readme.body.diff!, /^\+line2$/m);

  const committed = await get("committed.txt");
  assert.match(committed.body.diff!, /^\+on the card branch$/m);

  const untracked = await get("notes/draft.txt");
  assert.match(untracked.body.diff!, /new file mode/);
  assert.match(untracked.body.diff!, /^\+draft$/m);

  const deleted = await get("gone.txt");
  assert.match(deleted.body.diff!, /deleted file mode/);
  assert.match(deleted.body.diff!, /^-remove me$/m);

  const big = await get("big.txt");
  assert.ok(big.body.diff!.length < MAX_FILE_DIFF_CHARS + 200);
  assert.match(big.body.diff!, /改动太长，只显示前 200KB/);

  const unknown = await get("src/not-changed.ts");
  assert.equal(unknown.status, 404);
  assert.equal(unknown.body.code, "FILE_NOT_CHANGED");
});

test("members cannot write the file list or overlaps themselves", async (context) => {
  let status = 0;
  const { kernel } = setup(context, async (_agent, _packet, options) => {
    const response = await fetch(`${options.envOverrides!.KEEL_URL}/api/board/items/${itemId}`, {
      method: "PATCH",
      headers: { Authorization: `Bearer ${options.envOverrides!.KEEL_RUN_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ payload: { fileOverlaps: [] } }),
    });
    status = response.status;
    return "done";
  });
  const server = createHttpServer(kernel);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(() => { server.close(); });
  kernel.runtime.setKeelUrl(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  const item = task(kernel);
  const itemId = item.id;
  kernel.runtime.assignItem(item.id, "writer");
  await kernel.runtime.waitIdle();
  assert.equal(status, 403);
});
