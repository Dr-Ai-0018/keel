import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createKernel, type KeelKernel } from "../src/kernel.ts";
import { WorktreeService } from "../src/services/worktree.ts";

const submit = '```keel-result\n{"submit":"draft"}\n```';

async function until(kernel: KeelKernel, done: () => boolean): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (!done() && Date.now() < deadline) {
    await kernel.runtime.waitIdle();
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(done(), "condition not reached in time");
}

test("an acceptance check cut off by a restart runs again after the restart and reaches a result", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "keel-check-restart-"));
  const scratch = path.join(root, "scratch");
  fs.mkdirSync(scratch);
  const configPath = path.join(root, "keel.agents.json");
  fs.writeFileSync(configPath, JSON.stringify({
    agents: ["author", "reviewer"].map((id) => ({
      id, name: id, adapter: "mock", role: "member", capabilities: [], status: "idle",
    })),
    autonomy: { enabled: true, defaultReview: "peer", preReviewCheck: true, defaultSelfClaim: false },
  }));
  const overrides = {
    dbPath: path.join(root, "keel.db"), workspaceDir: path.join(root, "workspace"), agentsConfigPath: configPath,
  };

  // Before the restart the check never gets past preparing its working copy.
  let checkStarted = false;
  let afterRestart = false;
  t.mock.method(WorktreeService.prototype, "createScratchWorktree", () => {
    checkStarted = true;
    return afterRestart ? Promise.resolve({ path: scratch }) : new Promise(() => {});
  });
  t.mock.method(WorktreeService.prototype, "removeScratchWorktree", async () => []);

  const first = createKernel(overrides, { autoWake: false, mockHandler: () => submit });
  const item = first.board.createItem({
    zone: "tasks", kind: "task", title: "Fix totals", summary: "Make totals add up", author: "human-owner",
    payload: { acceptanceCommand: `node -e "process.exit(0)"` },
  });
  first.runtime.assignItem(item.id, "author");
  await until(first, () => checkStarted && Boolean(first.board.getItem(item.id)?.payload.pendingCheck));
  assert.equal(first.board.latestItemEvent(item.id, "review.check"), null);
  first.autonomy.dispose();
  first.close();

  afterRestart = true;
  checkStarted = false;
  let second: KeelKernel | null = null;
  second = createKernel(overrides, {
    autoWake: false,
    mockHandler: async (agent, packet) => {
      if (agent.id === "reviewer") await second!.autonomy.submitPeerReview(packet.slice!.id, agent.id, "approve", "ok");
      return "done";
    },
  });
  t.after(async () => {
    second!.autonomy.dispose();
    await second!.runtime.waitIdle();
    second!.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  await until(second, () => second!.board.getItem(item.id)?.status === "resolved");

  assert.ok(checkStarted, "the check did not run again after the restart");
  const check = second.board.latestItemEvent(item.id, "review.check");
  assert.equal(check?.payload.passed, true);
  assert.ok(second.board.latestItemEvent(item.id, "review.check_interrupted"));
  assert.equal(second.board.getItem(item.id)?.payload.pendingCheck, null);
});
