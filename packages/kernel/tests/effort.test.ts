import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import test from "node:test";
import type { RunEffort } from "@keel/shared";
import { argsWithEffort, supportsEffort } from "../src/adapters/effort.ts";
import { createKernel } from "../src/kernel.ts";
import { createHttpServer } from "../src/api/server.ts";

test("each member tool gets its own thinking depth arguments, replacing any depth already in its settings", () => {
  assert.deepEqual(argsWithEffort("claude-cli", ["--model", "opus", "--effort", "low"], "max"), ["--model", "opus", "--effort", "max"]);
  assert.deepEqual(argsWithEffort("claude-cli", ["--effort=low"], "high"), ["--effort", "high"]);
  assert.deepEqual(argsWithEffort("codex-cli", ["-p", "pro", "-c", 'model_reasoning_effort="low"', "-c", "x=1"], "high"),
    ["-p", "pro", "-c", "x=1", "-c", 'model_reasoning_effort="high"']);
  assert.deepEqual(argsWithEffort("codex-cli", ["--config=model_reasoning_effort=low"], "max"), ["-c", 'model_reasoning_effort="xhigh"']);
  assert.deepEqual(argsWithEffort("agy-cli", ["--effort", "none"], "max"), ["--effort", "max"]);
  assert.deepEqual(argsWithEffort("grok-cli", ["--effort", "low", "--reasoning-effort=medium"], "max"), ["--reasoning-effort", "xhigh"]);
  assert.deepEqual(argsWithEffort("grok-cli", [], "high"), ["--reasoning-effort", "high"]);
  assert.deepEqual(argsWithEffort("pi-cli", ["--thinking", "off", "--model", "m"], "max"), ["--model", "m", "--thinking", "max"]);
  assert.deepEqual(argsWithEffort("dsh-cli", ["--x"], "max"), ["--x"]);
  assert.deepEqual(argsWithEffort("claude-cli", ["--effort", "low"], undefined), ["--effort", "low"]);
  assert.equal(supportsEffort("dsh-cli"), false);
  assert.equal(supportsEffort("mock"), false);
});

test("an assignment can ask for a thinking depth, which is kept on the run record", async (t) => {
  const seen: Array<RunEffort | undefined> = [];
  const kernel = createKernel({ dbPath: ":memory:" }, {
    autoWake: false,
    mockHandler: async (_agent, _packet, options) => {
      seen.push(options.effort);
      return "done";
    },
  });
  kernel.worktree.updateConfig({ enabled: false });
  kernel.db.exec("DELETE FROM agents");
  kernel.runtime.registerAgent({ id: "worker", name: "worker", role: "member", adapter: "mock", status: "idle", capabilities: [] });
  const server = createHttpServer(kernel);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    kernel.close();
  });
  const create = () => kernel.board.createItem({ zone: "tasks", kind: "task", title: "Deep", summary: "", author: "human-owner" });
  const assign = (itemId: string, effort: unknown) => fetch(`${url}/api/items/${itemId}/assign`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ agentId: "worker", effort }),
  });

  const rejected = create();
  assert.equal((await assign(rejected.id, "extreme")).status, 400);
  assert.equal(kernel.board.getItem(rejected.id)?.owner, null);

  const deep = create();
  const plain = create();
  assert.equal((await assign(deep.id, "max")).status, 202);
  await kernel.runtime.waitIdle();
  assert.equal((await assign(plain.id, undefined)).status, 202);
  await kernel.runtime.waitIdle();

  assert.deepEqual(seen, ["max", undefined]);
  const [deepRun] = kernel.runtime.listRuns({ itemId: deep.id });
  const [plainRun] = kernel.runtime.listRuns({ itemId: plain.id });
  assert.equal(deepRun?.effort, "max");
  assert.equal(deepRun?.effortNote, "这个成员不支持调整思考深度，按平时的设置运行。");
  assert.equal(plainRun?.effort, null);
  assert.equal(plainRun?.effortNote, null);
  const listed = await (await fetch(`${url}/api/runs?itemId=${deep.id}`)).json() as { runs: Array<{ effort: string }> };
  assert.equal(listed.runs[0]?.effort, "max");
});
