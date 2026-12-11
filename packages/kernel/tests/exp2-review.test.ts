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
