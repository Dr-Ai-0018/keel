import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { spawnSync } from "node:child_process";
import test, { type TestContext } from "node:test";
import { createHttpServer } from "../src/api/server.ts";
import { createKernel } from "../src/kernel.ts";

function runGit(cwd: string, args: string[]): string {
  const res = spawnSync("git", args, { cwd, encoding: "utf8", shell: false, windowsHide: true });
  if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr || res.stdout}`);
  return (res.stdout ?? "").trim();
}

function setup(t: TestContext) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "keel-wt-async-"));
  runGit(repo, ["init", "-q", "-b", "main"]);
  runGit(repo, ["config", "user.name", "Keel Test"]);
  runGit(repo, ["config", "user.email", "keel@example.com"]);
  fs.writeFileSync(path.join(repo, "README.md"), "# Demo\n");
  runGit(repo, ["add", "."]);
  runGit(repo, ["commit", "-qm", "init"]);
  const kernel = createKernel({ dbPath: ":memory:", workspaceDir: repo }, { autoWake: false });
  kernel.worktree.updateConfig({ enabled: true });
  t.after(() => {
    kernel.close();
    for (const folder of [repo, `${repo}-worktrees`]) {
      fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
  const card = async (file: string) => {
    const item = kernel.board.createItem({ zone: "tasks", kind: "task", title: `Add ${file}`, summary: "", author: "human-owner" });
    const copy = (await kernel.worktree.ensureWorktree(item, repo))!;
    fs.writeFileSync(path.join(copy.path, file), `${file}\n`);
    return item;
  };
  return { repo, kernel, card };
}

test("two cards merged into the same repository at once both land, one after the other", async (t) => {
  const { repo, kernel, card } = setup(t);
  const first = await card("a.txt");
  const second = await card("b.txt");
  // A local edit in the main checkout must survive both merges.
  fs.writeFileSync(path.join(repo, "README.md"), "# Demo\nlocal edit\n");

  // Git notes when each of its commands starts and ends; use that to see whether any two overlapped.
  const trace = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "keel-git-trace-")), "events.jsonl");
  t.after(() => fs.rmSync(path.dirname(trace), { recursive: true, force: true }));
  process.env.GIT_TRACE2_EVENT = trace;
  let left, right;
  try {
    [left, right] = await Promise.all([
      kernel.worktree.mergeWorktree(first, repo),
      kernel.worktree.mergeWorktree(second, repo),
    ]);
  } finally {
    delete process.env.GIT_TRACE2_EVENT;
  }
  assert.equal(left.ok, true, left.error);
  assert.equal(right.ok, true, right.error);
  assert.deepEqual(left.filesChanged, ["a.txt"]);
  assert.deepEqual(right.filesChanged, ["b.txt"]);
  const read = (file: string) => fs.readFileSync(path.join(repo, file), "utf8").replace(/\r\n/g, "\n");
  assert.equal(read("a.txt"), "a.txt\n");
  assert.equal(read("b.txt"), "b.txt\n");
  assert.equal(read("README.md"), "# Demo\nlocal edit\n");
  assert.equal(runGit(repo, ["rev-list", "--count", "--merges", "HEAD"]), "2");
  assert.equal(runGit(repo, ["stash", "list"]), "");

  // No two git commands of the two merges ran at the same time.
  const commands = new Map<string, { argv: string; start?: string; end?: string }>();
  for (const line of fs.readFileSync(trace, "utf8").split(/\r?\n/).filter(Boolean)) {
    const event = JSON.parse(line) as { event: string; sid: string; time: string; argv?: string[] };
    if (event.sid.includes("/")) continue; // started by another git command, which is already counted
    const entry = commands.get(event.sid) ?? { argv: "" };
    if (event.event === "start") Object.assign(entry, { start: event.time, argv: (event.argv ?? []).slice(1).join(" ") });
    if (event.event === "exit") entry.end = event.time;
    commands.set(event.sid, entry);
  }
  const ran = [...commands.values()].filter((entry) => entry.start && entry.end)
    .sort((a, b) => (a.start! < b.start! ? -1 : 1));
  assert.ok(ran.some((entry) => entry.argv.startsWith("merge")), "the trace should include the merges");
  for (let i = 1; i < ran.length; i++) {
    assert.ok(ran[i - 1]!.end! <= ran[i]!.start!, `"git ${ran[i - 1]!.argv}" and "git ${ran[i]!.argv}" ran at the same time`);
  }

  // The second card's merge starts only after the first card's merge and clean-up are done.
  const steps = kernel.board.listEvents(0, 1000)
    .filter((event) => event.kind === "worktree.merged" || event.kind === "worktree.removed")
    .map((event) => `${event.kind}:${event.refId}`);
  assert.deepEqual(steps, [
    `worktree.merged:${first.id}`, `worktree.removed:${first.id}`,
    `worktree.merged:${second.id}`, `worktree.removed:${second.id}`,
  ]);
});

test("the kernel keeps answering while a merge is running", async (t) => {
  const { repo, kernel, card } = setup(t);
  const items = [await card("a.txt"), await card("b.txt"), await card("c.txt")];
  const server = createHttpServer(kernel);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.close(); });
  const health = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/health`;

  let ticks = 0;
  let longestGap = 0;
  let last = Date.now();
  const timer = setInterval(() => {
    const now = Date.now();
    longestGap = Math.max(longestGap, now - last);
    last = now;
    ticks += 1;
  }, 5);
  const started = Date.now();
  let merging = true;
  const merges = Promise.all(items.map((item) => kernel.worktree.mergeWorktree(item, repo)))
    .finally(() => { merging = false; });
  const answered: number[] = [];
  while (merging) {
    const asked = Date.now();
    const response = await fetch(health);
    assert.equal(response.ok, true);
    await response.arrayBuffer();
    if (merging) answered.push(Date.now() - asked);
  }
  const results = await merges;
  const took = Date.now() - started;
  clearInterval(timer);

  assert.ok(results.every((result) => result.ok), JSON.stringify(results));
  assert.ok(answered.length > 0, "the health check should be answered before the merges finish");
  assert.ok(ticks >= 3, `timers should keep firing during the merges (fired ${ticks} times in ${took}ms)`);
  // A kernel blocked by git would show a pause about as long as the merges themselves.
  assert.ok(longestGap < Math.max(took / 2, 250), `longest pause ${longestGap}ms out of ${took}ms`);
});
