import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import type { AddressInfo } from "node:net";
import { createKernel } from "../src/kernel.ts";
import { createHttpServer } from "../src/api/server.ts";
import { extractJsonFromText } from "../src/services/autonomy.ts";
import { formatCommitMessage, WorktreeService } from "../src/services/worktree.ts";
import { parseClaudeEvents } from "../src/adapters/cli-harness.ts";
import { parseAgyEvents, parseDshEvents, parsePiEvents } from "../src/adapters/extra-harnesses.ts";
import { buildSafeEnv, isHostSessionEnvKey } from "../src/infrastructure/process-runner.ts";

function runGit(cwd: string, args: string[]): string {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    shell: false,
    windowsHide: true,
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr || res.stdout}`);
  }
  return (res.stdout ?? "").trim();
}

function createTempGitRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "keel-wt-repo-"));
  runGit(dir, ["init", "-b", "main"]);
  runGit(dir, ["config", "user.name", "Keel Test"]);
  runGit(dir, ["config", "user.email", "keel@example.com"]);
  fs.writeFileSync(path.join(dir, "README.md"), "# Demo\nline1\n", "utf8");
  runGit(dir, ["add", "."]);
  runGit(dir, ["commit", "-m", "chore: init"]);
  return dir;
}

test("approval rejects a branch that advanced after submission", async (context) => {
  const repo = createTempGitRepo();
  const kernel = createKernel({ dbPath: ":memory:", workspaceDir: repo }, { autoWake: false, mockHandler: async (_, __, options) => {
    fs.writeFileSync(path.join(options.cwd, "result.txt"), "first");
    return '```keel-result\n{"submit":"ready"}\n```';
  } });
  context.after(() => {
    kernel.close();
    for (const folder of [repo, `${repo}-worktrees`]) fs.rmSync(folder, { recursive: true, force: true });
  });
  kernel.runtime.registerAgent({ id: "writer", name: "Writer", adapter: "mock", role: "member", capabilities: [], status: "idle" });
  const item = kernel.board.createItem({ zone: "tasks", kind: "task", title: "Check", summary: "", author: "human-owner", payload: { autonomy: { review: "human" } } });
  kernel.runtime.assignItem(item.id, "writer");
  await kernel.runtime.waitIdle();
  const copy = kernel.worktree.getActiveWorktree(item.id)!.path;
  const head = runGit(copy, ["rev-parse", "HEAD"]);
  fs.writeFileSync(path.join(copy, "result.txt"), "unreviewed");
  runGit(copy, ["add", "."]);
  runGit(copy, ["commit", "-m", "unreviewed"]);
  await assert.rejects(async () => kernel.autonomy.submitPeerReview(item.id, "peer", "approve", "OK"), /版本/);
  assert.equal(kernel.board.latestItemEvent(item.id, "item.submitted")?.payload.commitSha, head);
  assert.equal(kernel.board.getItem(item.id)?.ownerState, "reviewing");
  assert.equal(fs.existsSync(path.join(repo, "result.txt")), false);
});

for (const problem of ["broken index", "missing directory", "changed base directory"]) {
  test(`merge preserves pending work with a ${problem}`, async (context) => {
    const repo = createTempGitRepo();
    const baseDir = `${repo}-copies`;
    const kernel = createKernel({ dbPath: ":memory:", workspaceDir: repo }, { autoWake: false });
    context.after(() => {
      kernel.close();
      for (const folder of [repo, baseDir]) fs.rmSync(folder, { recursive: true, force: true });
    });
    kernel.worktree.updateConfig({ enabled: true, baseDir });
    const task = kernel.board.createItem({ zone: "tasks", kind: "task", title: "Merge", summary: "Ready", author: "human-owner" });
    const info = (await kernel.worktree.ensureWorktree(task, repo))!;
    fs.writeFileSync(path.join(info.path, "result.txt"), "ready");
    const moved = path.join(baseDir, "moved");
    if (problem === "broken index") {
      fs.writeFileSync(path.join(runGit(info.path, ["rev-parse", "--absolute-git-dir"]), "index"), "broken");
    } else {
      runGit(info.path, ["add", "."]);
      runGit(info.path, ["commit", "-m", "result"]);
      if (problem === "missing directory") fs.renameSync(info.path, moved);
    }
    const service = new WorktreeService(kernel.board, { enabled: true, baseDir: problem === "changed base directory" ? `${repo}-other` : baseDir });
    const result = await service.mergeWorktree(task, repo);
    if (problem === "changed base directory" && result.ok) {
      assert.equal(fs.readFileSync(path.join(repo, "result.txt"), "utf8"), "ready");
    } else {
      assert.equal(result.ok, false);
      assert.match(result.error!, problem === "broken index" ? /git status/ : /工作副本/);
      assert.equal(kernel.board.latestItemEvent(task.id, "worktree.merged"), null);
      assert.equal(fs.existsSync(path.join(problem === "missing directory" ? moved : info.path, "result.txt")), true);
    }
  });
}

for (const entry of ["peer", "human", "decision"]) {
  test(`${entry} approval keeps the submission open after a failed merge and permits retry`, async (context) => {
    const kernel = createKernel({ dbPath: ":memory:" }, { autoWake: false });
    context.after(() => kernel.close());
    const task = kernel.board.createItem({ zone: "tasks", kind: "task", title: "Merge", summary: "Ready", author: "human-owner" });
    kernel.board.submitItem(task.id, "writer", "Ready");
    const dispute = entry === "decision" ? (await kernel.autonomy.submitPeerReview(task.id, "peer", "escalate", "Check")).divergence : null;
    const server = createHttpServer(kernel);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    context.after(() => { server.close(); });
    const approve = async () => {
      if (dispute) return await kernel.secretary.applySovereignDecision({ divergenceId: dispute.id, action: "adopt", chosenOptionId: "opt-accept", note: "OK" });
      if (entry === "peer") return await kernel.autonomy.submitPeerReview(task.id, "peer", "approve", "OK");
      const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/items/${task.id}/review`, {
        method: "POST", body: JSON.stringify({ verdict: "approve" }),
      });
      if (!response.ok) throw new Error(`${response.status} ${(await response.json()).code}`);
    };
    kernel.worktree.mergeWorktree = async () => ({ ok: false, error: "git add failed" });
    await assert.rejects(approve(), /git add failed|409 WORKTREE_MERGE_FAILED/);
    assert.equal(kernel.board.getItem(task.id)?.ownerState, "reviewing");
    assert.equal(kernel.board.latestItemEvent(task.id, "worktree.merge_blocked")?.payload.reason, "git add failed");
    if (dispute) assert.notEqual(kernel.board.getItem(dispute.id)?.status, "resolved");
    kernel.worktree.mergeWorktree = async () => ({ ok: true });
    await approve();
    assert.equal(kernel.board.getItem(task.id)?.status, "resolved");
  });
}

test("secretary recommendation uses brain JSON with fence tolerance and falls back to rules", async () => {
  assert.deepEqual(
    extractJsonFromText('Sure! Here is my ranking:\n```json\n{"candidates":[{"agentId":"a","score":0.9,"reason":"good"}]}\n```\nHope this helps.'),
    { candidates: [{ agentId: "a", score: 0.9, reason: "good" }] },
  );

  let brainBehavior: "fenced-json" | "garbage" = "fenced-json";
  const kernel = createKernel(
    { dbPath: ":memory:" },
    {
      autoWake: false,
      mockHandler: async () => {
        if (brainBehavior === "fenced-json") {
          return '思考完成：\n```json\n{"candidates":[{"agentId":"worker-b","score":0.95,"reason":"最擅长此模块"},{"agentId":"worker-a","score":0.7,"reason":"备选"}]}\n```';
        }
        return "sorry I cannot output json right now";
      },
    },
  );
  const server = createHttpServer(kernel);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // Verify default pi-secretary exists with secretary role and default brain points to it
    assert.equal(kernel.autonomy.getConfig().secretaryBrainAgentId, "pi-secretary");
    assert.equal(kernel.runtime.getAgent("pi-secretary")?.role, "secretary");

    kernel.runtime.registerAgent({
      id: "brain-pi",
      name: "Pi Brain",
      adapter: "mock",
      role: "secretary",
      capabilities: ["coordination", "recommendation"],
      status: "idle",
    });
    kernel.runtime.registerAgent({
      id: "worker-a",
      name: "Worker A",
      adapter: "mock",
      role: "member",
      capabilities: ["frontend"],
      status: "idle",
    });
    kernel.runtime.registerAgent({
      id: "worker-b",
      name: "Worker B",
      adapter: "mock",
      role: "member",
      capabilities: ["backend", "sqlite"],
      status: "idle",
    });
    kernel.autonomy.updateConfig({
      secretaryBrainAgentId: "brain-pi",
      secretaryBrainTimeoutMs: 5_000,
    });

    const item = kernel.board.createItem({
      zone: "tasks",
      kind: "task",
      title: "Build sqlite backend",
      summary: "Implement sqlite storage",
      author: "human-owner",
    });

    // 1. LLM path with fenced JSON
    const res1 = await fetch(`${baseUrl}/api/items/${item.id}/recommend`);
    assert.equal(res1.status, 200);
    const data1 = (await res1.json()) as { source: string; candidates: Array<{ agentId: string; score: number }> };
    assert.equal(data1.source, "llm");
    assert.equal(data1.candidates[0]?.agentId, "worker-b");

    // 2. Invalid JSON -> rule fallback
    brainBehavior = "garbage";
    const res2 = await fetch(`${baseUrl}/api/items/${item.id}/recommend`);
    assert.equal(res2.status, 200);
    const data2 = (await res2.json()) as { source: string; fallbackReason?: string; candidates: Array<{ agentId: string }> };
    assert.equal(data2.source, "rule");
    assert.ok(data2.fallbackReason);
    assert.ok(data2.candidates.length >= 2);

    const recEvents = kernel.board.listEvents(0, 200).filter((e) => e.kind === "secretary.recommended");
    assert.equal(recEvents.length, 2);
    const recRuns = kernel.runtime.listRuns({ itemId: item.id }).filter((r) => r.purpose === "recommend");
    assert.equal(recRuns.length, 2);
    assert.equal(recRuns[0]?.agentId, "brain-pi");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    kernel.close();
  }
});

test("peer review picks different harness, supports approve and escalates after 2 rejections", async () => {
  let reviewMode: "approve" | "reject-loop" = "approve";
  const kernel = createKernel({ dbPath: ":memory:" }, { autoWake: false });
  const server = createHttpServer(kernel);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  // Register two distinct harness adapters to verify cross-harness selection
  const makeStubAdapter = (kind: "codex-cli" | "claude-cli") => ({
    kind,
    async invoke(_agent: unknown, packet: { runId?: string; prompt: string }, options: { envOverrides?: Record<string, string> }) {
      const token = options.envOverrides?.KEEL_RUN_TOKEN ?? "";
      const runId = packet.runId ?? "";
      if (packet.prompt.includes("You are reviewing a teammate's submission")) {
        const verdict = reviewMode === "approve" ? "approve" : "changes";
        const comment = reviewMode === "approve" ? "LGTM from peer" : "Needs fixes";
        const res = await fetch(`${baseUrl}/api/runs/${runId}/review`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ verdict, comment }),
        });
        assert.equal(res.status, 200);
        return { output: `reviewed:${verdict}` };
      }
      const res = await fetch(`${baseUrl}/api/runs/${runId}/submit`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ summary: "Completed implementation" }),
      });
      assert.equal(res.status, 200);
      return { output: "submitted" };
    },
  });

  kernel.runtime.registerAdapter(makeStubAdapter("codex-cli"));
  kernel.runtime.registerAdapter(makeStubAdapter("claude-cli"));

  try {
    // Only keep codex-member and claude-member active for deterministic cross-harness picking
    kernel.db.prepare(`DELETE FROM agents WHERE id NOT IN ('codex-member', 'claude-member', 'tianqing-secretary')`).run();

    // Case 1: peer review approves -> resolved
    const t1 = kernel.board.createItem({
      zone: "tasks",
      kind: "task",
      title: "Peer approved task",
      summary: "Should be reviewed by claude-member",
      author: "human-owner",
      payload: { autonomy: { review: "peer" } },
    });
    kernel.runtime.assignItem(t1.id, "codex-member");
    await kernel.runtime.waitIdle();

    const t1After = kernel.board.getItem(t1.id)!;
    assert.equal(t1After.status, "resolved");
    const reqEvt = kernel.board.listEvents(0, 200).find((e) => e.kind === "review.requested" && e.refId === t1.id);
    assert.equal(reqEvt?.payload.reviewerId, "claude-member");
    const revEvt = kernel.board.listEvents(0, 200).find((e) => e.kind === "item.reviewed" && e.refId === t1.id);
    assert.equal(revEvt?.payload.by, "claude-member");
    const reviewRuns = kernel.runtime.listRuns({ itemId: t1.id }).filter((r) => r.purpose === "review");
    assert.equal(reviewRuns.length, 1);

    // Case 2: peer rejects twice -> auto-escalates to divergence for human
    reviewMode = "reject-loop";
    const t2 = kernel.board.createItem({
      zone: "tasks",
      kind: "task",
      title: "Disputed task",
      summary: "Will be rejected twice",
      author: "human-owner",
      payload: { autonomy: { review: "peer" } },
    });
    kernel.runtime.assignItem(t2.id, "codex-member");
    await kernel.runtime.waitIdle();

    const t2After = kernel.board.getItem(t2.id)!;
    assert.equal(t2After.status, "active");
    assert.equal(t2After.ownerState, "reviewing");
    const divs = kernel.board.listItems({ zone: "divergences", status: "active" });
    const escalated = divs.find((d) => d.payload.refItemId === t2.id && d.payload.reason === "peer_review_escalated");
    assert.ok(escalated, "Expected peer_review_escalated divergence after 2 rejections");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    kernel.close();
  }
});

test("swarm offer, self-claim, contested claim event, and budget exhaustion", async () => {
  let offerClaimTarget: string | null = null;
  const kernel = createKernel(
    { dbPath: ":memory:" },
    {
      autoWake: false,
      mockHandler: async (agent, packet, options) => {
        const token = options.envOverrides?.KEEL_RUN_TOKEN ?? "";
        if (packet.prompt.includes("self-claimable tasks available") && offerClaimTarget && agent.id === "swarm-a") {
          const res = await fetch(`${baseUrl}/api/items/${offerClaimTarget}/claim`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({ reason: "Matches my skills" }),
          });
          assert.equal(res.status, 200);
          return "claimed";
        }
        if (packet.slice) {
          return {
            output: '```keel-result\n{"submit":"done via swarm"}\n```',
            usage: { inputTokens: 100, outputTokens: 50, totalCostUsd: 0.02 },
          };
        }
        return "no claim";
      },
    },
  );
  const server = createHttpServer(kernel);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    kernel.db.prepare(`DELETE FROM agents WHERE id != 'tianqing-secretary'`).run();
    kernel.runtime.registerAgent({
      id: "swarm-a",
      name: "Swarm A",
      adapter: "mock",
      role: "member",
      capabilities: ["coding"],
      status: "idle",
    });
    kernel.runtime.registerAgent({
      id: "swarm-b",
      name: "Swarm B",
      adapter: "mock",
      role: "member",
      capabilities: ["coding"],
      status: "idle",
    });

    const task = kernel.board.createItem({
      zone: "tasks",
      kind: "task",
      title: "Self claimable card",
      summary: "Anyone can pick this up",
      author: "human-owner",
      payload: { autonomy: { selfClaim: true, review: "none" } },
    });
    offerClaimTarget = task.id;

    // Enable autonomy via HTTP PATCH
    const cfgRes = await fetch(`${baseUrl}/api/config/autonomy`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: true, defaultSelfClaim: true, swarmCooldownMs: 60_000 }),
    });
    assert.equal(cfgRes.status, 200);

    await new Promise((r) => setTimeout(r, 80));
    await kernel.runtime.waitIdle();

    const events = kernel.board.listEvents(0, 300);
    assert.ok(events.some((e) => e.kind === "swarm.offered"));
    assert.ok(events.some((e) => e.kind === "owner.claimed" && e.payload.self === true));
    assert.equal(kernel.board.getItem(task.id)?.status, "resolved");

    // Contested claim records claim.contested and returns 409
    const t2 = kernel.board.createItem({
      zone: "tasks",
      kind: "task",
      title: "Contested card",
      summary: "Race condition test",
      author: "human-owner",
    });
    kernel.board.claimOwner(t2.id, "swarm-a", "editing");
    const contestRes = await fetch(`${baseUrl}/api/items/${t2.id}/claim`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ agentId: "swarm-b", self: true, reason: "want it" }),
    });
    assert.equal(contestRes.status, 409);
    const contestedEvt = kernel.board.listEvents(0, 400).find((e) => e.kind === "claim.contested" && e.refId === t2.id);
    assert.ok(contestedEvt);
    assert.equal(contestedEvt.actor, "swarm-b");

    // Budget exhaustion blocks new runs and creates secretary briefing
    const bPatch = await fetch(`${baseUrl}/api/budget`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ maxRuns: 1 }),
    });
    assert.equal(bPatch.status, 200);
    const bSnap = (await bPatch.json()) as { exhausted: boolean };
    assert.equal(bSnap.exhausted, true);

    const assignBlocked = await fetch(`${baseUrl}/api/items/${t2.id}/assign`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ agentId: "swarm-a" }),
    });
    assert.equal(assignBlocked.status, 409);
    const blockedBody = (await assignBlocked.json()) as { code?: string };
    assert.equal(blockedBody.code, "BUDGET_EXHAUSTED");

    const briefings = kernel.secretary.listBriefings("open");
    assert.ok(briefings.some((b) => b.headline.includes("预算已耗尽")));
    assert.ok(kernel.board.listEvents(0, 400).some((e) => e.kind === "budget.exhausted"));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    kernel.close();
  }
});

test("worktree isolates writes, auto-commits with project format, merges with filesChanged, and handles conflicts", async () => {
  assert.equal(
    formatCommitMessage("chore: {title}（keel {itemId}）", { id: "item_1", title: "实现活动记录" }),
    "chore: 实现活动记录（keel item_1）",
  );

  const repoDir = createTempGitRepo();
  const worktreesBase = `${repoDir}-worktrees`;
  const kernel = createKernel(
    { dbPath: ":memory:", workspaceDir: repoDir },
    {
      autoWake: false,
      mockHandler: async (_agent, packet, options) => {
        if (packet.slice?.title === "Clean feature") {
          // Verify cwd is inside the isolated worktree, not repoDir
          assert.notEqual(path.resolve(options.cwd), path.resolve(repoDir));
          fs.writeFileSync(path.join(options.cwd, "feature.txt"), "hello from worktree\n", "utf8");
          return '```keel-result\n{"submit":"Added feature.txt"}\n```';
        }
        if (packet.slice?.title === "Conflicting feature") {
          fs.writeFileSync(path.join(options.cwd, "README.md"), "# Demo\nfrom-worktree\n", "utf8");
          return '```keel-result\n{"submit":"Updated README"}\n```';
        }
        return "ok";
      },
    },
  );
  const server = createHttpServer(kernel);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    kernel.runtime.registerAgent({
      id: "wt-worker",
      name: "WT Worker",
      adapter: "mock",
      role: "member",
      capabilities: ["coding"],
      status: "idle",
    });

    // 1. Clean merge path
    const tClean = kernel.board.createItem({
      zone: "tasks",
      kind: "task",
      title: "Clean feature",
      summary: "Create feature.txt",
      author: "human-owner",
    });
    kernel.runtime.assignItem(tClean.id, "wt-worker");
    await kernel.runtime.waitIdle();

    const approveRes = await fetch(`${baseUrl}/api/items/${tClean.id}/review`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ verdict: "approve", comment: "ship it" }),
    });
    assert.equal(approveRes.status, 200);
    assert.equal(fs.readFileSync(path.join(repoDir, "feature.txt"), "utf8").trim(), "hello from worktree");

    // The card's commit is the merge's second parent (date order alone is ambiguous within one second).
    const logMsg = runGit(repoDir, ["log", "-1", "--pretty=%s", "HEAD^2"]);
    assert.ok(logMsg.includes(`chore: Clean feature（keel ${tClean.id}）`), `Unexpected git log: ${logMsg}`);

    const events = kernel.board.listEvents(0, 200);
    assert.ok(events.some((e) => e.kind === "worktree.created" && e.refId === tClean.id));
    const mergedEvt = events.find((e) => e.kind === "worktree.merged" && e.refId === tClean.id);
    assert.ok(mergedEvt);
    assert.deepEqual(mergedEvt.payload.filesChanged, ["feature.txt"]);
    assert.ok(events.some((e) => e.kind === "worktree.removed" && e.refId === tClean.id));

    // 2. Conflict path
    const tConflict = kernel.board.createItem({
      zone: "tasks",
      kind: "task",
      title: "Conflicting feature",
      summary: "Modify README.md",
      author: "human-owner",
    });
    kernel.runtime.assignItem(tConflict.id, "wt-worker");
    await kernel.runtime.waitIdle();

    // Advance main with a conflicting edit to README.md
    fs.writeFileSync(path.join(repoDir, "README.md"), "# Demo\nfrom-main\n", "utf8");
    runGit(repoDir, ["add", "README.md"]);
    runGit(repoDir, ["commit", "-m", "chore: conflicting main edit"]);

    const conflictRes = await fetch(`${baseUrl}/api/items/${tConflict.id}/review`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ verdict: "approve", comment: "try merge" }),
    });
    assert.equal(conflictRes.status, 409);
    const conflictBody = (await conflictRes.json()) as { code?: string; conflictFiles?: string[] };
    assert.equal(conflictBody.code, "WORKTREE_CONFLICT");
    assert.deepEqual(conflictBody.conflictFiles, ["README.md"]);

    // Main repo must be clean after merge --abort
    assert.equal(runGit(repoDir, ["status", "--porcelain"]), "");
    assert.ok(kernel.board.listEvents(0, 300).some((e) => e.kind === "worktree.conflict" && e.refId === tConflict.id));
    assert.ok(
      kernel.board
        .listItems({ zone: "divergences", status: "active" })
        .some((d) => d.payload.refItemId === tConflict.id && d.payload.reason === "worktree_merge_conflict"),
    );

    // Clean up retained conflict worktree
    await kernel.worktree.removeWorktree(tConflict.id, repoDir, "abandoned");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    kernel.close();
    fs.rmSync(worktreesBase, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("swarm re-offers unclaimed cards periodically even when board set is unchanged", async () => {
  // Non-git workspace: offers skip the scratch checkout, keeping this timing test fast.
  const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), "keel-reoffer-"));
  const kernel = createKernel(
    { dbPath: ":memory:", workspaceDir },
    {
      autoWake: false,
      mockHandler: async () => "not claiming right now",
    },
  );
  try {
    kernel.db.prepare(`DELETE FROM agents WHERE id NOT IN ('tianqing-secretary', 'pi-secretary')`).run();
    kernel.runtime.registerAgent({
      id: "reluctant-member",
      name: "Reluctant",
      adapter: "mock",
      role: "member",
      capabilities: ["coding"],
      status: "idle",
    });

    kernel.board.createItem({
      zone: "tasks",
      kind: "task",
      title: "Unclaimed task",
      summary: "Nobody claimed on first offer",
      author: "human-owner",
      payload: { autonomy: { selfClaim: true } },
    });

    kernel.autonomy.updateConfig({
      enabled: true,
      defaultSelfClaim: true,
      swarmCooldownMs: 60,
      swarmReofferMs: 120,
    });

    const countOffers = () => kernel.board
      .listEvents(0, 200)
      .filter((e) => e.kind === "swarm.offered" && e.payload.agentId === "reluctant-member");
    const deadline = Date.now() + 3_000;
    while (countOffers().length < 2 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    await kernel.runtime.waitIdle();

    const offers = countOffers();
    assert.ok(offers.length >= 2, `Expected periodic re-offer (>=2), got ${offers.length}`);
  } finally {
    kernel.close();
    fs.rmSync(workspaceDir, { recursive: true, force: true });
  }
});

test("budget checks, recommendations and escalation preserve pending tasks on automatic merge conflicts", async () => {
  // 1. CLI usage parsers for agy, grok (camelCase), dsh (multi-step), pi (multi-message + cost)
  const toEvents = (lines: string[]) => lines.map((raw) => ({ raw, parsed: JSON.parse(raw) as Record<string, unknown> }));

  const grokOut = parseClaudeEvents(
    toEvents([
      '{"type":"system","subtype":"init","session_id":"grok_1"}',
      '{"type":"result","subtype":"success","result":"ok","usage":{"inputTokens":16655,"outputTokens":22,"cacheReadTokens":1152,"cacheWriteTokens":0}}',
    ]),
  );
  assert.equal(grokOut.usage?.inputTokens, 16655);
  assert.equal(grokOut.usage?.outputTokens, 22);
  assert.equal(grokOut.usage?.cachedInputTokens, 1152);
  assert.equal(grokOut.usage?.cacheCreationTokens, 0);

  const agyOut = parseAgyEvents(
    toEvents([
      '{"event":"init","conversation_id":"agy_1","init":{}}',
      '{"event":"result","result":{"conversation_id":"agy_1","status":"SUCCESS","response":"ok","usage":{"input_tokens":10662,"output_tokens":241,"cache_read_tokens":100}}}',
    ]),
  );
  assert.equal(agyOut.usage?.inputTokens, 10662);
  assert.equal(agyOut.usage?.outputTokens, 241);
  assert.equal(agyOut.usage?.cachedInputTokens, 100);

  const dshOut = parseDshEvents(
    toEvents([
      '{"type":"session","sessionId":"session-1"}',
      '{"type":"status","phase":"step_end","turn":1,"step":1,"usage":{"inputTokens":1000,"outputTokens":20}}',
      '{"type":"status","phase":"step_end","turn":1,"step":2,"usage":{"inputTokens":500,"outputTokens":10}}',
      '{"type":"final","sessionId":"session-1","text":"done"}',
    ]),
  );
  assert.equal(dshOut.usage?.inputTokens, 1500);
  assert.equal(dshOut.usage?.outputTokens, 30);

  const piOut = parsePiEvents(
    toEvents([
      '{"type":"session","id":"pi_1"}',
      '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"step1"}],"usage":{"input":500,"output":100,"cacheRead":200,"cacheWrite":0,"cost":{"total":0,"totalFromProvider":false}}}}',
      '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"step2"}],"usage":{"input":50,"output":25,"cacheRead":300,"cacheWrite":10,"cost":{"total":0.005,"totalFromProvider":true}}}}',
      '{"type":"agent_end","willRetry":false}',
    ]),
  );
  assert.equal(piOut.usage?.inputTokens, 550);
  assert.equal(piOut.usage?.outputTokens, 125);
  assert.equal(piOut.usage?.cachedInputTokens, 500);
  assert.equal(piOut.usage?.cacheCreationTokens, 10);
  assert.equal(piOut.usage?.totalCostUsd, 0.005);

  // 2. Host env stripping: ANTHROPIC_BASE_URL & CLAUDE_CODE_ACCOUNT_UUID stripped unless overridden
  assert.equal(isHostSessionEnvKey("ANTHROPIC_BASE_URL"), true);
  assert.equal(isHostSessionEnvKey("CLAUDE_CODE_ACCOUNT_UUID"), true);
  const prevBase = process.env.ANTHROPIC_BASE_URL;
  const prevAcct = process.env.CLAUDE_CODE_ACCOUNT_UUID;
  process.env.ANTHROPIC_BASE_URL = "https://host-leak.example";
  process.env.CLAUDE_CODE_ACCOUNT_UUID = "host-uuid";
  try {
    const cleanEnv = buildSafeEnv();
    assert.equal(cleanEnv.ANTHROPIC_BASE_URL, undefined);
    assert.equal(cleanEnv.CLAUDE_CODE_ACCOUNT_UUID, undefined);
    const overriddenEnv = buildSafeEnv({ ANTHROPIC_BASE_URL: "https://member.example", CLAUDE_CONFIG_DIR: "/tmp/claude-isolated" });
    assert.equal(overriddenEnv.ANTHROPIC_BASE_URL, "https://member.example");
    assert.equal(overriddenEnv.CLAUDE_CONFIG_DIR, "/tmp/claude-isolated");
  } finally {
    if (prevBase === undefined) delete process.env.ANTHROPIC_BASE_URL;
    else process.env.ANTHROPIC_BASE_URL = prevBase;
    if (prevAcct === undefined) delete process.env.CLAUDE_CODE_ACCOUNT_UUID;
    else process.env.CLAUDE_CODE_ACCOUNT_UUID = prevAcct;
  }

  // 3. Budget pre-check (does not leave card claimed), wallMs resets on update, skipReview=false preserves autonomy.review,
  //    recommend emits run.finished & marks unreported usage, escalation emits item.reviewed & refItemId on creation
  const repoDir = createTempGitRepo();
  const worktreesBase = fs.mkdtempSync(path.join(os.tmpdir(), "keel-wt-smoke-"));
  const kernel = createKernel(
    { dbPath: ":memory:", workspaceDir: repoDir },
    {
      autoWake: false,
      mockHandler: async (_agent, packet, options) => {
        if (packet.prompt.includes("Keel secretary brain")) {
          return '{"candidates":[{"agentId":"m-worker","score":0.9,"reason":"ok"}]}';
        }
        if (packet.slice?.title === "SkipReview conflict task") {
          fs.writeFileSync(path.join(options.cwd, "README.md"), "# Demo\nfrom-skip-review\n", "utf8");
          return '```keel-result\n{"submit":"edited README in skipReview mode"}\n```';
        }
        return '```keel-result\n{"submit":"done"}\n```';
      },
    },
  );
  kernel.worktree.updateConfig({ enabled: true, baseDir: worktreesBase, keepOnDone: false });

  try {
    kernel.db.prepare(`DELETE FROM agents WHERE id NOT IN ('tianqing-secretary')`).run();
    kernel.runtime.registerAgent({
      id: "m-brain",
      name: "Brain",
      adapter: "mock",
      role: "secretary",
      capabilities: ["recommendation"],
      status: "idle",
    });
    kernel.runtime.registerAgent({
      id: "m-worker",
      name: "Worker",
      adapter: "mock",
      role: "member",
      capabilities: ["coding"],
      status: "idle",
    });
    kernel.autonomy.updateConfig({ secretaryBrainAgentId: "m-brain", secretaryBrainTimeoutMs: 5_000 });

    // 3a. Recommend finishes cleanly, emits run.finished, marks unreported usage, and does not block assign
    const recCard = kernel.board.createItem({
      zone: "tasks",
      kind: "task",
      title: "Recommend lifecycle check",
      summary: "Check recommend run state",
      author: "human-owner",
      payload: { autonomy: { review: "none" } },
    });
    await kernel.autonomy.recommendAssignees(recCard.id);
    const recRun = kernel.runtime.listRuns({ itemId: recCard.id }).find((r) => r.purpose === "recommend");
    assert.equal(recRun?.state, "finished");
    assert.equal(recRun?.usage?.unreported, true);
    assert.ok(
      kernel.board.listEvents(0, 200).some((e) => e.kind === "run.finished" && e.payload.purpose === "recommend"),
      "Expected run.finished event for recommend run",
    );

    // 3b. assignItem with skipReview: false must NOT overwrite payload.autonomy.review === "none"
    kernel.runtime.assignItem(recCard.id, "m-worker", { skipReview: false });
    await kernel.runtime.waitIdle();
    assert.equal(kernel.board.getItem(recCard.id)?.status, "resolved");

    // 3c. Budget wallMs resets when configured after startup
    await new Promise((r) => setTimeout(r, 80));
    const snap = kernel.budget.updateLimits({ maxWallMs: 5_000 });
    assert.ok(snap.used.wallMs < 50, `Expected wallMs to reset on limit set, got ${snap.used.wallMs}`);
    assert.equal(snap.exhausted, false);

    // 3d. Budget exhausted before assignItem must NOT leave card claimed
    kernel.budget.updateLimits({ maxRuns: 1 }); // recCard already consumed 1 task run
    const blockedCard = kernel.board.createItem({
      zone: "tasks",
      kind: "task",
      title: "Should stay unclaimed",
      summary: "Budget is exhausted",
      author: "human-owner",
    });
    assert.throws(
      () => kernel.runtime.assignItem(blockedCard.id, "m-worker"),
      (err: unknown) => err instanceof Error && "code" in err && (err as { code?: string }).code === "BUDGET_EXHAUSTED",
    );
    const afterReject = kernel.board.getItem(blockedCard.id)!;
    assert.equal(afterReject.owner, null);
    assert.equal(afterReject.ownerState, "idle");

    // Reset budget for remaining checks
    kernel.budget.updateLimits({ maxRuns: null, maxWallMs: null, reset: true });

    // 3e. Peer review escalate emits item.reviewed AND divergence has refItemId on creation (no follow-up item.amended)
    const escCard = kernel.board.createItem({
      zone: "tasks",
      kind: "task",
      title: "Escalated card",
      summary: "Will be escalated",
      author: "human-owner",
      payload: { autonomy: { review: "peer" } },
    });
    kernel.board.claimOwner(escCard.id, "m-worker", "editing");
    kernel.board.submitItem(escCard.id, "m-worker", "Ready for peer review");
    const escRes = await kernel.autonomy.submitPeerReview(escCard.id, "peer-rev", "escalate", "Need human call");
    assert.equal(escRes.escalated, true);
    assert.equal(escRes.divergence?.payload.refItemId, escCard.id);
    const revEvents = kernel.board.listEvents(0, 500).filter((e) => e.kind === "item.reviewed" && e.refId === escCard.id);
    assert.equal(revEvents.length, 1);
    assert.equal(revEvents[0]?.payload.verdict, "escalate");
    assert.equal(revEvents[0]?.payload.escalated, true);
    const divAmends = kernel.board
      .listEvents(0, 500)
      .filter((e) => e.kind === "item.amended" && e.refId === escRes.divergence?.id);
    assert.equal(divAmends.length, 0, "Divergence should carry refItemId on creation without follow-up amend");

    // 3f. SkipReview merge conflict must NOT mark card as resolved
    const conflictCard = kernel.board.createItem({
      zone: "tasks",
      kind: "task",
      title: "SkipReview conflict task",
      summary: "Will conflict on merge",
      author: "human-owner",
      payload: { autonomy: { review: "none" } },
    });
    // Pre-create worktree and advance main branch on README.md to force a conflict
    await kernel.worktree.ensureWorktree(conflictCard, repoDir);
    fs.writeFileSync(path.join(repoDir, "README.md"), "# Demo\nfrom-main-branch\n", "utf8");
    runGit(repoDir, ["add", "README.md"]);
    runGit(repoDir, ["commit", "-m", "chore: advance main"]);

    kernel.runtime.assignItem(conflictCard.id, "m-worker");
    await kernel.runtime.waitIdle();

    const conflictAfter = kernel.board.getItem(conflictCard.id)!;
    assert.equal(conflictAfter.status, "active", "SkipReview card with merge conflict must NOT become resolved");
    assert.equal(conflictAfter.ownerState, "waiting");
    assert.ok(
      kernel.board.listEvents(0, 500).some((e) => e.kind === "worktree.conflict" && e.refId === conflictCard.id),
    );
    await kernel.worktree.removeWorktree(conflictCard.id, repoDir, "abandoned");
  } finally {
    kernel.close();
    fs.rmSync(worktreesBase, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("sovereign decision on peer_review_escalated divergence resolves & merges on opt-accept, or requests changes & reruns on opt-revise", async () => {
  const repoDir = createTempGitRepo();
  const worktreesBase = fs.mkdtempSync(path.join(os.tmpdir(), "keel-wt-sovereign-"));
  let rerunPromptSeen = "";

  const kernel = createKernel(
    { dbPath: ":memory:", workspaceDir: repoDir },
    {
      autoWake: false,
      mockHandler: async (_agent, packet, options) => {
        if (packet.slice?.title === "Sovereign accept task") {
          fs.writeFileSync(path.join(options.cwd, "accepted.txt"), "approved by sovereign\n", "utf8");
          return '```keel-result\n{"submit":"implemented feature"}\n```';
        }
        if (packet.slice?.title === "Sovereign revise task") {
          rerunPromptSeen = packet.prompt;
          return '```keel-result\n{"submit":"revised per sovereign decision"}\n```';
        }
        return "ok";
      },
    },
  );
  kernel.worktree.updateConfig({ enabled: true, baseDir: worktreesBase, keepOnDone: false });

  try {
    kernel.db.prepare(`DELETE FROM agents WHERE id NOT IN ('tianqing-secretary')`).run();
    kernel.runtime.registerAgent({
      id: "author-a",
      name: "Author A",
      adapter: "mock",
      role: "member",
      capabilities: ["coding"],
      status: "idle",
    });

    // Case 1: opt-accept -> approves, resolves, releases owner, and merges worktree
    const tAccept = kernel.board.createItem({
      zone: "tasks",
      kind: "task",
      title: "Sovereign accept task",
      summary: "Should resolve and merge on opt-accept",
      author: "human-owner",
      payload: { autonomy: { review: "human" } },
    });
    kernel.runtime.assignItem(tAccept.id, "author-a");
    await kernel.runtime.waitIdle();
    assert.equal(kernel.board.getItem(tAccept.id)?.ownerState, "reviewing");

    const esc1 = await kernel.autonomy.submitPeerReview(tAccept.id, "peer-b", "escalate", "Dispute on approach");
    assert.equal(esc1.escalated, true);

    const dec1 = await kernel.secretary.applySovereignDecision({
      divergenceId: esc1.divergence!.id,
      action: "adopt",
      chosenOptionId: "opt-accept",
      note: "采纳当前提交",
      actor: "human-owner",
    });
    assert.equal(dec1.divergence.status, "resolved");
    assert.equal(dec1.refItem?.status, "resolved");
    assert.equal(dec1.refItem?.owner, null);
    assert.equal(dec1.refItem?.ownerState, "done");
    assert.equal(fs.readFileSync(path.join(repoDir, "accepted.txt"), "utf8").trim(), "approved by sovereign");
    assert.ok(
      kernel.board.listEvents(0, 500).some((e) => e.kind === "worktree.merged" && e.refId === tAccept.id),
      "Expected worktree.merged event on opt-accept",
    );

    // Case 2: opt-revise -> resets rejectionCount, requests changes, reruns author, no duplicate mail to author
    const tRevise = kernel.board.createItem({
      zone: "tasks",
      kind: "task",
      title: "Sovereign revise task",
      summary: "Should request changes and rerun on opt-revise",
      author: "human-owner",
      payload: { autonomy: { review: "human" }, rejectionCount: 2 },
    });
    kernel.board.claimOwner(tRevise.id, "author-a", "editing");
    kernel.board.submitItem(tRevise.id, "author-a", "First draft");
    const esc2 = await kernel.autonomy.submitPeerReview(tRevise.id, "peer-b", "escalate", "Needs edge-case fix");

    const dec2 = await kernel.secretary.applySovereignDecision({
      divergenceId: esc2.divergence!.id,
      action: "adopt",
      chosenOptionId: "opt-revise",
      note: "请按审核意见补齐边界处理",
      actor: "human-owner",
    });
    assert.equal(dec2.divergence.status, "resolved");
    assert.ok(dec2.rerunId, "Expected automatic rerun on opt-revise");
    await kernel.runtime.waitIdle();

    const tReviseAfter = kernel.board.getItem(tRevise.id)!;
    assert.equal(tReviseAfter.payload.rejectionCount, 0);
    assert.ok(rerunPromptSeen.includes("请按审核意见补齐边界处理"));
    const mailsToAuthor = kernel.board
      .listEvents(0, 500)
      .filter((e) => e.kind === "mail.sent" && e.refId === esc2.divergence!.id && e.payload.to === "author-a");
    assert.equal(mailsToAuthor.length, 0, "Should not send duplicate wake mail to already-dispatched author");
  } finally {
    kernel.close();
    fs.rmSync(worktreesBase, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("automatic merge retries a conflict without requesting review and keeps both edits", async () => {
  const repoDir = createTempGitRepo();
  const states: string[] = [];
  const kernel = createKernel({ dbPath: ":memory:", workspaceDir: repoDir }, {
    autoWake: false,
    mockHandler: async (_, packet, options) => {
      const file = path.join(options.cwd, "README.md");
      if (packet.prompt.includes("合并冲突")) {
        states.push(packet.slice!.ownerState);
        runGit(options.cwd, ["merge", "--no-edit", "-X", "theirs", "main"]);
        fs.appendFileSync(file, "task\n");
        return '```keel-result\n{"submit":"combined"}\n```';
      }
      fs.writeFileSync(file, "task\n");
      const res = await fetch(`${options.envOverrides!.KEEL_URL}/api/runs/${packet.runId}/submit`, {
        method: "POST",
        headers: { Authorization: `Bearer ${options.envOverrides!.KEEL_RUN_TOKEN}` },
        body: JSON.stringify({ summary: "first" }),
      });
      const body = await res.json() as { item: { ownerState: string } };
      states.push(body.item.ownerState);
      return "submitted";
    },
  });
  const server = createHttpServer(kernel);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  kernel.runtime.setKeelUrl(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  try {
    kernel.runtime.registerAgent({ id: "author", name: "author", role: "member", adapter: "mock", status: "idle", capabilities: [] });
    kernel.autonomy.updateConfig({ enabled: true, defaultSelfClaim: false });
    const item = kernel.board.createItem({
      zone: "tasks", kind: "task", title: "Combine edits", summary: "", author: "human-owner",
      payload: { autonomy: { review: "none", selfClaim: false } },
    });
    await kernel.worktree.ensureWorktree(item, repoDir);
    fs.writeFileSync(path.join(repoDir, "README.md"), "main\n");
    runGit(repoDir, ["commit", "-am", "edit main"]);
    kernel.runtime.assignItem(item.id, "author");
    await kernel.runtime.waitIdle();
    assert.deepEqual(states, ["editing", "editing"]);
    assert.equal(kernel.board.getItem(item.id)?.status, "resolved");
    assert.equal(runGit(repoDir, ["show", "HEAD:README.md"]).replaceAll("\r", ""), "main\ntask");
    assert.equal(kernel.board.listItems({ zone: "divergences", status: "active" }).length, 0);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    kernel.close();
    fs.rmSync(`${repoDir}-worktrees`, { recursive: true, force: true, maxRetries: 5 });
    fs.rmSync(repoDir, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("conflict escalation config: default human, multi-select, empty [], and validation", async () => {
  const kernel = createKernel({ dbPath: ":memory:", port: 0 }, { autoWake: false });
  const server = createHttpServer(kernel);
  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;

    // Default is ["human"]
    const initial = (await (await fetch(`${base}/api/config/autonomy`)).json()) as {
      autonomy: { conflictEscalation: string[] };
    };
    assert.deepEqual(initial.autonomy.conflictEscalation, ["human"]);

    // Multi-select with deduplication (reserved names accepted)
    const multiRes = await fetch(`${base}/api/config/autonomy`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ conflictEscalation: ["human", "peer_arbiter", "all_vote", "human"] }),
    });
    assert.equal(multiRes.status, 200);
    const multiBody = (await multiRes.json()) as { autonomy: { conflictEscalation: string[] } };
    assert.deepEqual(multiBody.autonomy.conflictEscalation, ["human", "peer_arbiter", "all_vote"]);

    // Empty array [] ("none")
    const emptyRes = await fetch(`${base}/api/config/autonomy`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ conflictEscalation: [] }),
    });
    assert.equal(emptyRes.status, 200);
    const emptyBody = (await emptyRes.json()) as { autonomy: { conflictEscalation: string[] } };
    assert.deepEqual(emptyBody.autonomy.conflictEscalation, []);

    // Invalid option rejected with 400
    const badRes = await fetch(`${base}/api/config/autonomy`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ conflictEscalation: ["unknown_path"] }),
    });
    assert.equal(badRes.status, 400);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    kernel.close();
  }
});

test("autonomous merge conflict auto-wakes owner to merge main, preserve both edits, re-submit, peer review, and record member_self resolution", async () => {
  const repoDir = createTempGitRepo();
  const worktreesBase = fs.mkdtempSync(path.join(os.tmpdir(), "keel-wt-auto-conflict-"));
  let conflictWokeCount = 0;

  const kernel = createKernel(
    { dbPath: ":memory:", port: 0, workspaceDir: repoDir },
    {
      autoWake: false,
      mockHandler: async (agent, packet, options) => {
        const env = options.envOverrides ?? {};
        const url = env.KEEL_URL!;
        const token = env.KEEL_RUN_TOKEN!;
        const runId = env.KEEL_RUN_ID!;
        const headers = { "Content-Type": "application/json", Authorization: `Bearer ${token}` };

        if (packet.prompt.includes("You are reviewing a teammate's submission")) {
          const res = await fetch(`${url}/api/runs/${runId}/review`, {
            method: "POST",
            headers,
            body: JSON.stringify({ verdict: "approve", comment: "LGTM" }),
          });
          assert.equal(res.status, 200);
          return "approved";
        }

        if (packet.prompt.includes("合并冲突")) {
          conflictWokeCount += 1;
          // Merge latest main, preserve both edits, commit, and resubmit
          const mergeRes = spawnSync("git", ["merge", "--no-edit", "main"], { cwd: options.cwd, encoding: "utf8" });
          if (mergeRes.status !== 0) {
            const mainContent = spawnSync("git", ["show", "main:shared.txt"], { cwd: options.cwd, encoding: "utf8" }).stdout.trim();
            fs.writeFileSync(path.join(options.cwd, "shared.txt"), `${mainContent}\nfrom-task-b\n`, "utf8");
            spawnSync("git", ["add", "shared.txt"], { cwd: options.cwd, encoding: "utf8" });
            spawnSync("git", ["commit", "--no-edit"], { cwd: options.cwd, encoding: "utf8" });
          }
          const subRes = await fetch(`${url}/api/runs/${runId}/submit`, {
            method: "POST",
            headers,
            body: JSON.stringify({ summary: "Resolved merge conflict keeping both edits" }),
          });
          assert.equal(subRes.status, 200);
          return "resolved conflict";
        }

        return "noop";
      },
    },
  );
  const server = createHttpServer(kernel);

  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const { port } = server.address() as AddressInfo;
    kernel.runtime.setKeelUrl(`http://127.0.0.1:${port}`);
    kernel.worktree.updateConfig({ enabled: true, baseDir: worktreesBase, keepOnDone: false, targetBranch: "main" });
    kernel.autonomy.updateConfig({
      enabled: true,
      defaultSelfClaim: false,
      defaultReview: "peer",
      conflictEscalation: ["human"],
      swarmCooldownMs: 60_000,
    });

    kernel.db.prepare(`DELETE FROM agents WHERE id NOT IN ('tianqing-secretary', 'pi-secretary')`).run();
    kernel.runtime.registerAgent({
      id: "member-a",
      name: "Member A",
      adapter: "mock",
      role: "member",
      capabilities: ["coding"],
      status: "idle",
    });
    kernel.runtime.registerAgent({
      id: "member-b",
      name: "Member B",
      adapter: "mock",
      role: "member",
      capabilities: ["coding"],
      status: "idle",
    });

    fs.writeFileSync(path.join(repoDir, "shared.txt"), "base\n", "utf8");
    spawnSync("git", ["add", "shared.txt"], { cwd: repoDir });
    spawnSync("git", ["commit", "-m", "add shared.txt"], { cwd: repoDir });

    const taskA = kernel.board.createItem({
      zone: "tasks",
      kind: "task",
      title: "Task A",
      summary: "Edit shared.txt",
      author: "human-owner",
      payload: { autonomy: { review: "peer" } },
    });
    const taskB = kernel.board.createItem({
      zone: "tasks",
      kind: "task",
      title: "Task B",
      summary: "Also edit shared.txt",
      author: "human-owner",
      payload: { autonomy: { review: "peer" } },
    });

    // Both worktrees branch from base
    const wtA = (await kernel.worktree.ensureWorktree(taskA, repoDir))!;
    const wtB = (await kernel.worktree.ensureWorktree(taskB, repoDir))!;
    fs.writeFileSync(path.join(wtA.path, "shared.txt"), "base\nfrom-task-a\n", "utf8");
    fs.writeFileSync(path.join(wtB.path, "shared.txt"), "base\nfrom-task-b\n", "utf8");

    // Task A merges cleanly first
    kernel.board.claimOwner(taskA.id, "member-a", "editing");
    kernel.board.submitItem(taskA.id, "member-a", "Task A done");
    const mergeA = await kernel.autonomy.submitPeerReview(taskA.id, "member-b", "approve", "ok");
    assert.equal(mergeA.mergeConflict, undefined);
    assert.equal(kernel.board.getItem(taskA.id)?.status, "resolved");

    // Task B conflicts on peer review approve -> auto-wakes member-b -> resolves -> resubmits -> peer approves -> merges
    kernel.board.claimOwner(taskB.id, "member-b", "editing");
    kernel.board.submitItem(taskB.id, "member-b", "Task B initial");
    const mergeB = await kernel.autonomy.submitPeerReview(taskB.id, "member-a", "approve", "ok");
    assert.equal(mergeB.mergeConflict, true);

    await kernel.runtime.waitIdle();

    assert.equal(conflictWokeCount, 1, "Should auto-wake member-b once to resolve conflict");
    assert.equal(kernel.board.getItem(taskB.id)?.status, "resolved");
    const finalShared = fs.readFileSync(path.join(repoDir, "shared.txt"), "utf8");
    assert.match(finalShared, /from-task-a/);
    assert.match(finalShared, /from-task-b/);

    const events = kernel.board.listEvents(0, 500);
    const resolvedEvt = events.find((e) => e.kind === "divergence.resolved");
    assert.ok(resolvedEvt, "Expected divergence.resolved event in ledger");
    assert.equal(resolvedEvt.actor, "member-b");
    assert.equal(resolvedEvt.payload.decidedBy, "member-b");
    assert.equal(resolvedEvt.payload.resolutionPath, "member_self");
    assert.equal(
      events.some((e) => e.kind === "sovereign.decided"),
      false,
      "Human should not be invoked when member resolves conflict",
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    kernel.close();
    fs.rmSync(worktreesBase, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("conflict escalation fallback: human escalates and records human path; empty [] stays blocked without escalating", async () => {
  for (const mode of ["human", "none"] as const) {
    const repoDir = createTempGitRepo();
    const worktreesBase = fs.mkdtempSync(path.join(os.tmpdir(), `keel-wt-esc-${mode}-`));

    const kernel = createKernel(
      { dbPath: ":memory:", workspaceDir: repoDir },
      {
        autoWake: false,
        mockHandler: async () => "cannot resolve without submitting",
      },
    );
    try {
      kernel.worktree.updateConfig({ enabled: true, baseDir: worktreesBase, keepOnDone: false, targetBranch: "main" });
      kernel.autonomy.updateConfig({
        enabled: true,
        defaultSelfClaim: false,
        defaultReview: "peer",
        conflictEscalation: mode === "human" ? ["human"] : [],
        swarmCooldownMs: 60_000,
      });

      kernel.db.prepare(`DELETE FROM agents WHERE id NOT IN ('tianqing-secretary', 'pi-secretary')`).run();
      kernel.runtime.registerAgent({
        id: "member-x",
        name: "Member X",
        adapter: "mock",
        role: "member",
        capabilities: ["coding"],
        status: "idle",
      });

      fs.writeFileSync(path.join(repoDir, "conflict.txt"), "v0\n", "utf8");
      spawnSync("git", ["add", "conflict.txt"], { cwd: repoDir });
      spawnSync("git", ["commit", "-m", "add conflict.txt"], { cwd: repoDir });

      const item = kernel.board.createItem({
        zone: "tasks",
        kind: "task",
        title: `Conflict fallback ${mode}`,
        summary: "Test fallback",
        author: "human-owner",
        payload: { autonomy: { review: "peer" } },
      });
      const wt = (await kernel.worktree.ensureWorktree(item, repoDir))!;
      fs.writeFileSync(path.join(wt.path, "conflict.txt"), "from-branch\n", "utf8");
      fs.writeFileSync(path.join(repoDir, "conflict.txt"), "from-main\n", "utf8");
      spawnSync("git", ["add", "conflict.txt"], { cwd: repoDir });
      spawnSync("git", ["commit", "-m", "main change"], { cwd: repoDir });

      kernel.board.claimOwner(item.id, "member-x", "editing");
      kernel.board.submitItem(item.id, "member-x", "initial");
      const merge = await kernel.autonomy.submitPeerReview(item.id, "human-owner", "approve", "ok");
      assert.equal(merge.mergeConflict, true);

      await kernel.runtime.waitIdle();

      const div = kernel.board
        .listItems({ zone: "divergences" })
        .find((d) => d.payload.reason === "worktree_merge_conflict" && d.payload.refItemId === item.id)!;
      assert.ok(div);

      const escalationHighlights = kernel.board.listEvents(0, 500).filter((event) =>
        event.kind === "highlight.flagged" && event.refId === item.id &&
        String(event.payload.note ?? "").startsWith("合并冲突需要人工处理："));
      if (mode === "human") {
        assert.equal(div.payload.escalationPath, "human");
        assert.equal(escalationHighlights.length, 1, "Expected conflict escalation highlight to human");

        // Human decides -> divergence.resolved records human path
        await kernel.secretary.applySovereignDecision({
          divergenceId: div.id,
          action: "adopt",
          chosenOptionId: "opt-manual",
          note: "人工接管",
          actor: "human-owner",
        });
        const resolvedEvt = kernel.board
          .listEvents(0, 500)
          .find((e) => e.kind === "divergence.resolved" && e.refId === div.id);
        assert.equal(resolvedEvt?.payload.decidedBy, "human-owner");
        assert.equal(resolvedEvt?.payload.resolutionPath, "human");
      } else {
        assert.equal(div.payload.escalationPath, "none");
        assert.equal(kernel.board.getItem(item.id)?.payload.conflictExhausted, true);
        assert.equal(escalationHighlights.length, 0, "Empty conflictEscalation must not escalate to human");
        const openDivBriefings = kernel.secretary.listBriefings("open").filter((b) => b.refItemId === div.id);
        assert.equal(openDivBriefings.length, 0, "Empty conflictEscalation should not leave an open escalation briefing");
      }
    } finally {
      kernel.close();
      fs.rmSync(worktreesBase, { recursive: true, force: true });
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  }
});
