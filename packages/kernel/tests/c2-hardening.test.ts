import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import type { AddressInfo } from "node:net";
import { createKernel } from "../src/kernel.ts";
import { createHttpServer } from "../src/api/server.ts";
import { parseMergeBlockedFiles, WorktreeService } from "../src/services/worktree.ts";

function runGit(cwd: string, args: string[]): string {
  const res = spawnSync("git", args, { cwd, encoding: "utf8", shell: false, windowsHide: true });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr || res.stdout}`);
  }
  return (res.stdout ?? "").trim();
}

function createTempGitRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "keel-c2-repo-"));
  runGit(dir, ["init", "-b", "main"]);
  runGit(dir, ["config", "user.name", "Keel Test"]);
  runGit(dir, ["config", "user.email", "keel@example.com"]);
  fs.writeFileSync(path.join(dir, "README.md"), "# Demo\nline1\n", "utf8");
  runGit(dir, ["add", "."]);
  runGit(dir, ["commit", "-m", "chore: init"]);
  return dir;
}

function cleanupRepo(repoDir: string): void {
  fs.rmSync(`${repoDir}-worktrees`, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  fs.rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

async function listen(kernel: ReturnType<typeof createKernel>) {
  const server = createHttpServer(kernel);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { server, baseUrl: `http://127.0.0.1:${port}` };
}

test("offers and peer reviews run in throwaway checkouts, never dirty the main checkout, and claim at most one card", async () => {
  const repoDir = createTempGitRepo();
  let baseUrl = "";
  const seen: { offerCwds: string[]; reviewCwd?: string; reviewSawFeature?: boolean; secondClaim?: { status: number; code?: string } } = {
    offerCwds: [],
  };
  const ids: { a?: string; b?: string } = {};
  const kernel = createKernel(
    { dbPath: ":memory:", workspaceDir: repoDir },
    {
      autoWake: false,
      mockHandler: async (agent, packet, options) => {
        const token = options.envOverrides?.KEEL_RUN_TOKEN ?? "";
        const headers = { "Content-Type": "application/json", Authorization: `Bearer ${token}` };
        if (packet.prompt.includes("self-claimable tasks available")) {
          seen.offerCwds.push(options.cwd);
          // Misbehave: start "working" inside the offer.
          fs.writeFileSync(path.join(options.cwd, `stray-${agent.id}.js`), "oops\n", "utf8");
          if (agent.id === "swarm-a") {
            const first = await fetch(`${baseUrl}/api/items/${ids.a}/claim`, {
              method: "POST",
              headers,
              body: JSON.stringify({ reason: "fits me" }),
            });
            assert.equal(first.status, 200);
            const second = await fetch(`${baseUrl}/api/items/${ids.b}/claim`, {
              method: "POST",
              headers,
              body: JSON.stringify({ reason: "greedy" }),
            });
            seen.secondClaim = { status: second.status, code: ((await second.json()) as { code?: string }).code };
          }
          return "offer handled";
        }
        if (packet.prompt.includes("You are reviewing a teammate's submission")) {
          seen.reviewCwd = options.cwd;
          seen.reviewSawFeature = fs.existsSync(path.join(options.cwd, "feature-a.txt"));
          fs.writeFileSync(path.join(options.cwd, "feature-a.txt"), "reviewer tampered\n", "utf8");
          const res = await fetch(`${baseUrl}/api/runs/${packet.runId}/review`, {
            method: "POST",
            headers,
            body: JSON.stringify({ verdict: "approve", comment: "LGTM" }),
          });
          assert.equal(res.status, 200);
          return "reviewed";
        }
        if (packet.slice) {
          fs.writeFileSync(path.join(options.cwd, "feature-a.txt"), "from worker\n", "utf8");
          return '```keel-result\n{"submit":"added feature-a.txt"}\n```';
        }
        return "ok";
      },
    },
  );
  const { server, baseUrl: url } = await listen(kernel);
  baseUrl = url;

  try {
    kernel.db.prepare(`DELETE FROM agents WHERE id != 'tianqing-secretary'`).run();
    for (const id of ["swarm-a", "swarm-b"]) {
      kernel.runtime.registerAgent({ id, name: id, adapter: "mock", role: "member", capabilities: ["coding"], status: "idle" });
    }
    const autonomy = { selfClaim: true, review: "peer" };
    ids.a = kernel.board.createItem({ zone: "tasks", kind: "task", title: "Card A", summary: "add feature-a.txt", author: "human-owner", payload: { autonomy } }).id;
    ids.b = kernel.board.createItem({ zone: "tasks", kind: "task", title: "Card B", summary: "something else", author: "human-owner", payload: { autonomy } }).id;

    kernel.autonomy.updateConfig({ enabled: true, defaultSelfClaim: true, defaultReview: "peer", swarmCooldownMs: 60_000 });
    await new Promise((r) => setTimeout(r, 80));
    await kernel.runtime.waitIdle();

    // Offers ran outside the main checkout, and the greedy second claim was refused.
    assert.ok(seen.offerCwds.length >= 1);
    for (const cwd of seen.offerCwds) {
      assert.notEqual(path.resolve(cwd), path.resolve(repoDir));
    }
    assert.deepEqual(seen.secondClaim, { status: 409, code: "OFFER_ALREADY_CLAIMED" });
    assert.equal(kernel.board.getItem(ids.b)?.owner ?? null, null);

    // Review saw the submission's files in its own snapshot; its edits were discarded.
    assert.ok(seen.reviewCwd);
    assert.notEqual(path.resolve(seen.reviewCwd), path.resolve(repoDir));
    assert.equal(seen.reviewSawFeature, true);
    assert.equal(kernel.board.getItem(ids.a)?.status, "resolved");
    assert.equal(fs.readFileSync(path.join(repoDir, "feature-a.txt"), "utf8").trim(), "from worker");

    // Main checkout is clean and no stray file leaked into it.
    assert.equal(runGit(repoDir, ["status", "--porcelain"]), "");
    assert.equal(fs.existsSync(path.join(repoDir, "stray-swarm-a.js")), false);

    const events = kernel.board.listEvents(0, 1000);
    const dirty = events.filter((e) => e.kind === "worktree.scratch_dirty");
    assert.ok(dirty.some((e) => e.payload.purpose === "swarm_offer"));
    assert.ok(dirty.some((e) => e.payload.purpose === "review" && (e.payload.files as string[]).includes("feature-a.txt")));

    // Scratch checkouts are gone.
    const scratchDir = path.join(`${repoDir}-worktrees`, "_scratch");
    assert.deepEqual(fs.existsSync(scratchDir) ? fs.readdirSync(scratchDir) : [], []);
    assert.ok(!runGit(repoDir, ["worktree", "list"]).includes("_scratch"));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    kernel.close();
    cleanupRepo(repoDir);
  }
});

test("a task run on a divergence card uses a throwaway checkout and leaves no worktree behind", async () => {
  const repoDir = createTempGitRepo();
  let seenCwd = "";
  const kernel = createKernel(
    { dbPath: ":memory:", workspaceDir: repoDir },
    {
      autoWake: false,
      mockHandler: async (_agent, _packet, options) => {
        seenCwd = options.cwd;
        fs.writeFileSync(path.join(options.cwd, "stray.txt"), "acting on the decision\n", "utf8");
        return "decision noted";
      },
    },
  );
  try {
    kernel.runtime.registerAgent({ id: "member-a", name: "member-a", adapter: "mock", role: "member", capabilities: ["coding"], status: "idle" });
    const divergence = kernel.board.openDivergence("tianqing-secretary", "审核升级", "需要决策", [
      { id: "opt-accept", proposedBy: "tianqing-secretary", label: "采纳", rationale: "a" },
      { id: "opt-revise", proposedBy: "member-a", label: "修改", rationale: "b" },
    ]);
    const queued = kernel.runtime.enqueueRun("member-a", "分歧已决策", { sliceId: divergence.id, purpose: "task" });
    await queued.done;
    await kernel.runtime.waitIdle();

    assert.ok(seenCwd);
    assert.notEqual(path.resolve(seenCwd), path.resolve(repoDir));
    assert.equal(runGit(repoDir, ["status", "--porcelain"]), "");
    assert.equal(runGit(repoDir, ["worktree", "list"]).split("\n").length, 1);
    assert.ok(!runGit(repoDir, ["branch", "--list"]).includes(divergence.id));
    const kinds = kernel.board.listEvents(0, 1000).map((e) => e.kind);
    assert.ok(!kinds.includes("worktree.created"));
  } finally {
    kernel.close();
    cleanupRepo(repoDir);
  }
});

test("a branch mismatch blocks the merge without switching the main checkout", async () => {
  const repoDir = createTempGitRepo();
  const kernel = createKernel({ dbPath: ":memory:", workspaceDir: repoDir }, { autoWake: false });
  try {
    const item = kernel.board.createItem({ zone: "tasks", kind: "task", title: "Add file", summary: "", author: "human-owner" });
    const wt = (await kernel.worktree.ensureWorktree(item, repoDir))!;
    fs.writeFileSync(path.join(wt.path, "new.txt"), "task\n");
    runGit(repoDir, ["switch", "-c", "personal"]);
    const head = runGit(repoDir, ["rev-parse", "main"]);
    const merge = await kernel.worktree.mergeWorktree(item, repoDir);
    assert.equal(merge.blocked, true);
    assert.equal(runGit(repoDir, ["branch", "--show-current"]), "personal");
    assert.equal(runGit(repoDir, ["rev-parse", "main"]), head);
    assert.ok(kernel.board.listEvents().some((e) => e.kind === "worktree.merge_blocked" && e.refId === item.id));
    assert.ok(kernel.secretary.listBriefings("open").some((b) => b.summary.includes("personal") && b.summary.includes("main")));
    const restarted = new WorktreeService(kernel.board, kernel.worktree.getConfig());
    assert.equal((await restarted.mergeWorktree(item, repoDir)).blocked, true);
    assert.equal(runGit(repoDir, ["rev-parse", "personal"]), head);
  } finally {
    kernel.close();
    cleanupRepo(repoDir);
  }
});

test("a successful merge restores local edits and leaves older stashes alone", async () => {
  const repoDir = createTempGitRepo();
  const kernel = createKernel({ dbPath: ":memory:", workspaceDir: repoDir }, { autoWake: false });
  try {
    const file = path.join(repoDir, "README.md");
    fs.appendFileSync(file, "earlier\n");
    runGit(repoDir, ["stash", "push", "-m", "earlier"]);
    const prior = runGit(repoDir, ["rev-parse", "refs/stash"]);
    const item = kernel.board.createItem({ zone: "tasks", kind: "task", title: "Edit heading", summary: "", author: "human-owner" });
    const wt = (await kernel.worktree.ensureWorktree(item, repoDir))!;
    fs.writeFileSync(path.join(wt.path, "README.md"), "# Updated\nline1\n");
    fs.appendFileSync(file, "local\n");
    fs.writeFileSync(path.join(repoDir, "staged.txt"), "keep staged\n");
    runGit(repoDir, ["add", "staged.txt"]);
    assert.equal((await kernel.worktree.mergeWorktree(item, repoDir)).ok, true);
    assert.equal(fs.readFileSync(file, "utf8").replaceAll("\r", ""), "# Updated\nline1\nlocal\n");
    assert.equal(runGit(repoDir, ["diff", "--cached", "--name-only"]), "staged.txt");
    assert.equal(runGit(repoDir, ["rev-parse", "refs/stash"]), prior);
  } finally {
    kernel.close();
    cleanupRepo(repoDir);
  }
});

test("a failed stash pop keeps the local files in the stash and reports its location", async () => {
  const blockedMessage = [
    "error: The following untracked working tree files would be overwritten by merge:",
    "\tnew.txt",
    "\tsrc/help.js",
    "Please move or remove them before you merge.",
    "Aborting",
  ].join("\n");
  assert.deepEqual(parseMergeBlockedFiles(blockedMessage), ["new.txt", "src/help.js"]);
  assert.equal(parseMergeBlockedFiles("CONFLICT (content): Merge conflict in README.md"), null);

  const repoDir = createTempGitRepo();
  const kernel = createKernel({ dbPath: ":memory:", workspaceDir: repoDir }, { autoWake: false });
  try {
    const item = kernel.board.createItem({ zone: "tasks", kind: "task", title: "Add new.txt", summary: "x", author: "human-owner" });
    const wt = await kernel.worktree.ensureWorktree(item, repoDir);
    assert.ok(wt);
    fs.writeFileSync(path.join(wt.path, "new.txt"), "from card\n", "utf8");

    // Someone wrote into the main checkout directly.
    fs.writeFileSync(path.join(repoDir, "new.txt"), "stray in main\n", "utf8");
    fs.writeFileSync(path.join(repoDir, "README.md"), "# Demo\nedited in main\n", "utf8");

    const merge = await kernel.worktree.mergeWorktree(item, repoDir);
    assert.equal(merge.ok, true);
    assert.equal(merge.conflict, undefined);
    assert.equal(fs.readFileSync(path.join(repoDir, "new.txt"), "utf8").trim(), "from card");
    assert.match(runGit(repoDir, ["stash", "list"]), /keel: 合并/);
    assert.equal(runGit(repoDir, ["show", "stash@{0}^3:new.txt"]), "stray in main");
    assert.ok(kernel.secretary.listBriefings("open").some((b) =>
      b.refItemId === item.id && b.summary.includes("stash@{0}")));

    const events = kernel.board.listEvents(0, 200);
    const stashed = events.find((e) => e.kind === "worktree.main_dirty_stashed");
    assert.ok(stashed);
    assert.deepEqual([...(stashed.payload.files as string[])].sort(), ["README.md", "new.txt"]);
    assert.ok(!events.some((e) => e.kind === "worktree.conflict"));
    assert.equal(kernel.board.listItems({ zone: "divergences", status: "active" }).length, 0);
  } finally {
    kernel.close();
    cleanupRepo(repoDir);
  }
});

async function runReviewScenario(
  behaviours: Array<"fail" | "silent" | "approve">,
  conflictEscalation: Array<"human">,
) {
  let reviewAttempt = 0;
  const reviewers: string[] = [];
  let baseUrl = "";
  const repoDir = createTempGitRepo();
  const kernel = createKernel(
    { dbPath: ":memory:", workspaceDir: repoDir },
    {
      autoWake: false,
      mockHandler: async (agent, packet, options) => {
        if (packet.prompt.includes("You are reviewing a teammate's submission")) {
          reviewers.push(agent.id);
          const behaviour = behaviours[Math.min(reviewAttempt, behaviours.length - 1)];
          reviewAttempt += 1;
          if (behaviour === "fail") throw new Error("read ECONNRESET");
          if (behaviour === "silent") return "I looked at it.";
          const res = await fetch(`${baseUrl}/api/runs/${packet.runId}/review`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${options.envOverrides?.KEEL_RUN_TOKEN ?? ""}` },
            body: JSON.stringify({ verdict: "approve", comment: "ok" }),
          });
          assert.equal(res.status, 200);
          return "approved";
        }
        return '```keel-result\n{"submit":"done"}\n```';
      },
    },
  );
  const { server, baseUrl: url } = await listen(kernel);
  baseUrl = url;
  kernel.db.prepare(`DELETE FROM agents WHERE id != 'tianqing-secretary'`).run();
  for (const id of ["author", "rev-1", "rev-2", "rev-3", "rev-4"]) {
    kernel.runtime.registerAgent({ id, name: id, adapter: "mock", role: "member", capabilities: ["coding"], status: "idle" });
  }
  kernel.autonomy.updateConfig({ enabled: true, defaultSelfClaim: false, defaultReview: "peer", conflictEscalation });
  const item = kernel.board.createItem({
    zone: "tasks",
    kind: "task",
    title: "Review me",
    summary: "x",
    author: "human-owner",
    payload: { autonomy: { selfClaim: false, review: "peer" } },
  });
  kernel.runtime.assignItem(item.id, "author");
  for (let i = 0; i < 10; i += 1) {
    await kernel.runtime.waitIdle();
    await new Promise((r) => setTimeout(r, 20));
  }
  const close = async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    kernel.close();
    cleanupRepo(repoDir);
  };
  return { kernel, itemId: item.id, reviewers, close };
}

test("a failed or silent review run is handed to another member, excluding the author and earlier reviewers", async () => {
  const { kernel, itemId, reviewers, close } = await runReviewScenario(["fail", "silent", "approve"], ["human"]);
  try {
    assert.equal(reviewers.length, 3);
    assert.equal(new Set(reviewers).size, 3);
    assert.ok(!reviewers.includes("author"));
    assert.equal(kernel.board.getItem(itemId)?.status, "resolved");
    const failures = kernel.board.listEvents(0, 500).filter((e) => e.kind === "review.run_failed");
    assert.equal(failures.length, 2);
    assert.match(String(failures[0]!.payload.reason), /ECONNRESET/);
  } finally {
    await close();
  }
});

test("review runs that keep failing escalate to the human, or are recorded as stalled when no fallback is configured", async () => {
  const human = await runReviewScenario(["fail"], ["human"]);
  try {
    assert.equal(human.reviewers.length, 3);
    const div = human.kernel.board
      .listItems({ zone: "divergences", status: "active" })
      .find((d) => d.payload.refItemId === human.itemId && d.payload.reason === "peer_review_escalated");
    assert.ok(div, "expected escalation to human after 3 failed review runs");
  } finally {
    await human.close();
  }

  const none = await runReviewScenario(["fail"], []);
  try {
    assert.equal(none.reviewers.length, 3);
    assert.equal(none.kernel.board.listItems({ zone: "divergences", status: "active" }).length, 0);
    assert.ok(none.kernel.board.listEvents(0, 500).some((e) => e.kind === "review.stalled" && e.refId === none.itemId));
    assert.equal(none.kernel.board.getItem(none.itemId)?.payload.reviewStalled, true);
  } finally {
    await none.close();
  }
});
