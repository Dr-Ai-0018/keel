import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import type { AddressInfo } from "node:net";
import { createKernel } from "../src/kernel.ts";
import { createHttpServer } from "../src/api/server.ts";

function runGit(cwd: string, args: string[]): string {
  const res = spawnSync("git", args, { cwd, encoding: "utf8", shell: false, windowsHide: true });
  if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr || res.stdout}`);
  return (res.stdout ?? "").trim();
}

function createTempGitRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "keel-exp2-repo-"));
  runGit(dir, ["init", "-b", "main"]);
  runGit(dir, ["config", "user.name", "Keel Test"]);
  runGit(dir, ["config", "user.email", "keel@example.com"]);
  fs.writeFileSync(path.join(dir, "README.md"), "# Demo\n", "utf8");
  runGit(dir, ["add", "."]);
  runGit(dir, ["commit", "-m", "chore: init"]);
  return dir;
}

async function settle(kernel: ReturnType<typeof createKernel>, rounds = 40): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await kernel.runtime.waitIdle();
    await new Promise((r) => setTimeout(r, 50));
  }
}

test("pre-review check: a failing acceptance command bounces the card back without a model review; a passing one gets reviewed", async () => {
  const repoDir = createTempGitRepo();
  let baseUrl = "";
  const reviewPrompts: string[] = [];
  const kernel = createKernel(
    { dbPath: ":memory:", workspaceDir: repoDir },
    {
      autoWake: false,
      mockHandler: async (agent, packet, options) => {
        if (packet.prompt.includes("You are reviewing a teammate's submission")) {
          reviewPrompts.push(packet.prompt);
          const res = await fetch(`${baseUrl}/api/runs/${packet.runId}/review`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${options.envOverrides?.KEEL_RUN_TOKEN ?? ""}` },
            body: JSON.stringify({ verdict: "approve", comment: "ok" }),
          });
          assert.equal(res.status, 200);
          return "approved";
        }
        if (packet.prompt.includes("自动验收没通过")) {
          fs.writeFileSync(path.join(options.cwd, "ok.txt"), "fixed\n", "utf8");
          return '```keel-result\n{"submit":"fixed"}\n```';
        }
        fs.writeFileSync(path.join(options.cwd, "draft.txt"), "first try\n", "utf8");
        return '```keel-result\n{"submit":"first try"}\n```';
      },
    },
  );
  const server = createHttpServer(kernel);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    kernel.db.prepare(`DELETE FROM agents WHERE id != 'tianqing-secretary'`).run();
    for (const id of ["author", "reviewer"]) {
      kernel.runtime.registerAgent({ id, name: id, adapter: "mock", role: "member", capabilities: [], status: "idle" });
    }
    kernel.autonomy.updateConfig({ enabled: true, defaultReview: "peer", preReviewCheck: true });
    const command = `node -e "process.exit(require('fs').existsSync('ok.txt') ? 0 : 1)"`;
    const item = kernel.board.createItem({
      zone: "tasks",
      kind: "task",
      title: "Needs ok.txt",
      summary: "x",
      author: "human-owner",
      payload: { autonomy: { selfClaim: false, review: "peer" }, acceptanceCommand: command },
    });
    kernel.runtime.assignItem(item.id, "author");
    const deadline = Date.now() + 30_000;
    while (kernel.board.getItem(item.id)?.status !== "resolved" && Date.now() < deadline) {
      await settle(kernel, 2);
    }
    await settle(kernel, 2);

    const checks = kernel.board.listEvents(0, 1000).filter((e) => e.kind === "review.check");
    assert.deepEqual(checks.map((e) => e.payload.passed), [false, true]);
    assert.equal(reviewPrompts.length, 1, "only the passing submission costs a model review");
    assert.match(reviewPrompts[0]!, /acceptance check already passed/);
    assert.match(reviewPrompts[0]!, /never modify code/);
    assert.equal(kernel.board.getItem(item.id)?.status, "resolved");
    assert.equal(runGit(repoDir, ["status", "--porcelain"]), "");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    kernel.close();
    fs.rmSync(`${repoDir}-worktrees`, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    fs.rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("reviewer cost rank breaks ties between equally free reviewers", async () => {
  const pick = async (rank: string[]): Promise<string> => {
    const reviewers: string[] = [];
    const kernel = createKernel(
      { dbPath: ":memory:" },
      {
        autoWake: false,
        mockHandler: async (agent, packet) => {
          if (packet.prompt.includes("You are reviewing a teammate's submission")) {
            reviewers.push(agent.id);
            return "looked";
          }
          return '```keel-result\n{"submit":"done"}\n```';
        },
      },
    );
    try {
      kernel.db.prepare(`DELETE FROM agents WHERE id != 'tianqing-secretary'`).run();
      for (const id of ["author", "pricey", "cheap"]) {
        kernel.runtime.registerAgent({ id, name: id, adapter: "mock", role: "member", capabilities: [], status: "idle" });
      }
      // conflictEscalation [] keeps a silent review from cascading into more reviewers' runs.
      kernel.autonomy.updateConfig({ enabled: true, defaultReview: "peer", reviewerCostRank: rank, conflictEscalation: [] });
      const item = kernel.board.createItem({
        zone: "tasks", kind: "task", title: "t", summary: "x", author: "human-owner",
        payload: { autonomy: { selfClaim: false, review: "peer" } },
      });
      kernel.runtime.assignItem(item.id, "author");
      await kernel.runtime.waitIdle();
      return reviewers[0]!;
    } finally {
      kernel.close();
    }
  };
  assert.equal(await pick(["cheap", "pricey"]), "cheap");
  assert.equal(await pick(["pricey", "cheap"]), "pricey");
});

test("an explicit cost order can select a busy reviewer with queue capacity", () => {
  const kernel = createKernel({ dbPath: ":memory:" }, { autoWake: false });
  try {
    kernel.db.prepare(`DELETE FROM agents WHERE id != 'tianqing-secretary'`).run();
    kernel.runtime.registerAgent({ id: "author", name: "author", adapter: "codex-cli", role: "member", capabilities: [], status: "idle" });
    kernel.runtime.registerAgent({ id: "opus", name: "opus", adapter: "claude-cli", role: "member", capabilities: [], status: "idle" });
    kernel.runtime.registerAgent({ id: "local", name: "local", adapter: "pi-cli", role: "member", capabilities: [], status: "idle" });
    kernel.autonomy.updateConfig({ reviewerCostRank: ["local", "opus"] });
    const pick = () => (kernel.autonomy as unknown as { pickPeerReviewer(a: string): { id: string } | null }).pickPeerReviewer("author")?.id;
    assert.equal(pick(), "local");
    kernel.db.prepare(`UPDATE agents SET status = 'running' WHERE id = 'local'`).run();
    assert.equal(pick(), "local", "one running job does not push the review to a pricier member");
  } finally {
    kernel.close();
  }
});

async function peerKernel(options: {
  onTask: (prompt: string, cwd: string) => string;
  config: Parameters<ReturnType<typeof createKernel>["autonomy"]["updateConfig"]>[0];
  members: string[];
}) {
  const repoDir = createTempGitRepo();
  let baseUrl = "";
  const seen: { agentId: string; prompt: string; cwd: string }[] = [];
  const kernel = createKernel(
    { dbPath: ":memory:", workspaceDir: repoDir },
    {
      autoWake: false,
      mockHandler: async (agent, packet, opts) => {
        seen.push({ agentId: agent.id, prompt: packet.prompt, cwd: opts.cwd });
        if (packet.prompt.includes("You are reviewing a teammate's submission")) {
          const res = await fetch(`${baseUrl}/api/runs/${packet.runId}/review`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${opts.envOverrides?.KEEL_RUN_TOKEN ?? ""}` },
            body: JSON.stringify({ verdict: "approve", comment: `ok from ${agent.id}` }),
          });
          assert.equal(res.status, 200);
          return "approved";
        }
        return options.onTask(packet.prompt, opts.cwd);
      },
    },
  );
  const server = createHttpServer(kernel);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  kernel.db.prepare(`DELETE FROM agents WHERE id != 'tianqing-secretary'`).run();
  for (const id of options.members) {
    kernel.runtime.registerAgent({ id, name: id, adapter: "mock", role: "member", capabilities: [], status: "idle" });
  }
  kernel.autonomy.updateConfig({ enabled: true, defaultReview: "peer", conflictEscalation: [], ...options.config });
  const item = kernel.board.createItem({
    zone: "tasks", kind: "task", title: "Card", summary: "add work.txt", author: "human-owner",
    payload: { autonomy: { selfClaim: false, review: "peer" } },
  });
  const finish = async () => {
    const deadline = Date.now() + 30_000;
    while (kernel.board.getItem(item.id)?.status !== "resolved" && Date.now() < deadline) await settle(kernel, 2);
    await settle(kernel, 2);
  };
  const close = async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    kernel.close();
    fs.rmSync(`${repoDir}-worktrees`, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    fs.rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  };
  return { kernel, item, seen, repoDir, finish, close };
}

test("a spot check sends a peer approval to a second, different reviewer before merging", async () => {
  const ctx = await peerKernel({
    members: ["author", "first", "second"],
    config: { reviewerCostRank: ["first", "second"], reviewSpotCheckRate: 0.5 },
    onTask: (_prompt, cwd) => {
      fs.writeFileSync(path.join(cwd, "work.txt"), "done\n", "utf8");
      return '```keel-result\n{"submit":"added work.txt"}\n```';
    },
  });
  try {
    ctx.kernel.autonomy.random = () => 0.2;
    ctx.kernel.runtime.assignItem(ctx.item.id, "author");
    await ctx.finish();
    const reviewers = ctx.seen.filter((s) => s.prompt.includes("You are reviewing")).map((s) => s.agentId);
    assert.deepEqual(reviewers, ["first", "second"]);
    const kinds = ctx.kernel.board.listEvents(0, 1000).map((e) => e.kind);
    assert.equal(kinds.filter((k) => k === "review.spot_check").length, 1);
    assert.equal(ctx.kernel.board.getItem(ctx.item.id)?.status, "resolved");
    assert.equal(fs.readFileSync(path.join(ctx.repoDir, "work.txt"), "utf8").trim(), "done");
  } finally {
    await ctx.close();
  }
});

test("a configured adapter gets one fresh-session self-check in its worktree before the review", async () => {
  const ctx = await peerKernel({
    members: ["author", "reviewer"],
    config: { reviewerCostRank: ["reviewer"], selfCheckAdapters: ["mock"] },
    onTask: (prompt, cwd) => {
      if (prompt.includes("check it once more with fresh eyes")) {
        fs.writeFileSync(path.join(cwd, "work.txt"), "fixed by self-check\n", "utf8");
        return "found an edge case and fixed it";
      }
      fs.writeFileSync(path.join(cwd, "work.txt"), "first try\n", "utf8");
      return '```keel-result\n{"submit":"added work.txt"}\n```';
    },
  });
  try {
    ctx.kernel.runtime.assignItem(ctx.item.id, "author");
    await ctx.finish();
    const order = ctx.seen.map((s) => (s.prompt.includes("fresh eyes") ? "self-check" : s.prompt.includes("You are reviewing") ? "review" : "task"));
    assert.deepEqual(order, ["task", "self-check", "review"]);
    const task = ctx.seen[0]!;
    assert.equal(ctx.seen[1]!.cwd, task.cwd, "the self-check edits the card's own worktree");
    const events = ctx.kernel.board.listEvents(0, 1000);
    const selfCheckRun = events.find((e) => e.kind === "review.self_check")?.payload.runId;
    const started = events.find((e) => e.kind === "run.started" && e.payload.runId === selfCheckRun);
    assert.equal(started?.payload.resumeSessionId ?? null, null, "fresh session");
    assert.equal(ctx.kernel.board.getItem(ctx.item.id)?.status, "resolved");
    assert.equal(fs.readFileSync(path.join(ctx.repoDir, "work.txt"), "utf8").trim(), "fixed by self-check");
  } finally {
    await ctx.close();
  }
});

test("an idle member is re-woken quickly only for cards it has not been offered yet", async () => {
  const kernel = createKernel({ dbPath: ":memory:" }, { autoWake: false, mockHandler: async () => "nothing for me" });
  try {
    kernel.db.prepare(`DELETE FROM agents WHERE id != 'tianqing-secretary'`).run();
    kernel.runtime.registerAgent({ id: "m1", name: "m1", adapter: "mock", role: "member", capabilities: [], status: "idle" });
    const card = (title: string) =>
      kernel.board.createItem({ zone: "tasks", kind: "task", title, summary: title, author: "human-owner", payload: { autonomy: { selfClaim: true, review: "none" } } });
    const a = card("A");
    card("B");
    kernel.autonomy.updateConfig({ enabled: true, defaultSelfClaim: true, swarmCooldownMs: 0, swarmReofferMs: 60_000 });
    await settle(kernel, 4);
    const offers = () => kernel.board.listEvents(0, 1000).filter((e) => e.kind === "swarm.offered").length;
    assert.equal(offers(), 1);

    kernel.board.amendItem({ itemId: a.id, actor: "human-owner", status: "resolved", reason: "taken elsewhere" });
    assert.equal(kernel.autonomy.triggerSwarmOffers(), 0, "a shrunken list holds nothing new");
    card("C");
    await settle(kernel, 4);
    assert.equal(offers(), 2, "a new card wakes the member again");
  } finally {
    kernel.close();
  }
});
