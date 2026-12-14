import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import type { AgentDescriptor } from "@keel/shared";
import { createKernel } from "../src/kernel.ts";
import { publicAgent } from "../src/api/server.ts";

function member(id: string): AgentDescriptor {
  return { id, name: id, adapter: "mock", role: "member", capabilities: ["coding"], status: "idle", costTier: 1 };
}

test("members removed from the config stay in history but get no more work", async (context) => {
  const dir = mkdtempSync(path.join(tmpdir(), "keel-retired-"));
  const dbPath = path.join(dir, "keel.sqlite");

  const before = createKernel({ dbPath }, { autoWake: false });
  before.runtime.registerAgent(member("old-member"));
  before.runtime.registerAgent(member("kept-member"));
  before.close();

  const woken: string[] = [];
  const kernel = createKernel({ dbPath }, {
    autoWake: true,
    mockHandler: (agent) => {
      woken.push(agent.id);
      return "ok";
    },
  });
  context.after(() => {
    kernel.close();
    rmSync(dir, { recursive: true, force: true });
  });
  kernel.runtime.registerAgent(member("kept-member"));

  const old = kernel.runtime.getAgent("old-member");
  assert.equal(old?.name, "old-member", "older history still finds the name");
  assert.equal(old?.retired, true);
  assert.equal(publicAgent(old!).retired, true);
  assert.equal(kernel.runtime.getAgent("kept-member")?.retired, undefined);
  assert.ok(!kernel.runtime.taskMembers().some((agent) => agent.id === "old-member"));
  assert.ok(kernel.runtime.taskMembers().some((agent) => agent.id === "kept-member"));

  const item = kernel.board.createItem({ zone: "tasks", kind: "task", title: "小改动", summary: "", author: "tianqing" });
  assert.throws(() => kernel.runtime.assignItem(item.id, "old-member"), /current member config/);
  assert.throws(() => kernel.runtime.enqueueRun("old-member", "hi"), /current member config/);

  kernel.board.sendMail({ from: "kept-member", to: "old-member", subject: "在吗", body: "看一眼", hop: 0 });
  await kernel.dispatcher.waitIdle();
  assert.deepEqual(woken, []);

  kernel.board.sendMail({ from: "old-member", to: "kept-member", subject: "在吗", body: "看一眼", hop: 0 });
  await kernel.dispatcher.waitIdle();
  assert.deepEqual(woken, ["kept-member"]);
});
