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
import { formatCommitMessage } from "../src/services/worktree.ts";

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

test("M6a: secretary recommendation uses brain JSON with fence tolerance and falls back to rules", async () => {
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

test("M6a: peer review picks different harness, supports approve and escalates after 2 rejections", async () => {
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

test("M6a: swarm offer, self-claim, contested claim event, and budget exhaustion", async () => {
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

test("M6b: worktree isolates writes, auto-commits with project format, merges with filesChanged, and handles conflicts", async () => {
  assert.equal(
    formatCommitMessage("chore: {title}（keel {itemId}）", { id: "item_1", title: "实现账本" }),
    "chore: 实现账本（keel item_1）",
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

    const logMsg = runGit(repoDir, ["log", "-n", "2", "--pretty=%s"]);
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
    kernel.worktree.removeWorktree(tConflict.id, repoDir, "abandoned");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    kernel.close();
    fs.rmSync(worktreesBase, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("M6a: swarm re-offers unclaimed cards periodically even when board set is unchanged", async () => {
  const kernel = createKernel(
    { dbPath: ":memory:" },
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

    await new Promise((r) => setTimeout(r, 320));
    await kernel.runtime.waitIdle();

    const offers = kernel.board
      .listEvents(0, 200)
      .filter((e) => e.kind === "swarm.offered" && e.payload.agentId === "reluctant-member");
    assert.ok(offers.length >= 2, `Expected periodic re-offer (>=2), got ${offers.length}`);
  } finally {
    kernel.close();
  }
});
