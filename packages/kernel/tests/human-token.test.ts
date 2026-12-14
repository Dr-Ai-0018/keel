import assert from "node:assert/strict";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { createKernel } from "../src/kernel.ts";
import { createHttpServer } from "../src/api/server.ts";
import { prepareHumanToken } from "../src/api/human-token.ts";

const TOKEN = "a".repeat(64);

async function setup(t: TestContext, humanToken?: string) {
  let runToken = "";
  const kernel = createKernel({ dbPath: ":memory:" }, {
    autoWake: false,
    mockHandler: async (_, __, options) => {
      runToken = options.envOverrides?.KEEL_RUN_TOKEN ?? "";
      const res = await fetch(baseUrl + "/api/board", { headers: { Authorization: `Bearer ${runToken}` } });
      return `board ${res.status}`;
    },
  });
  kernel.worktree.updateConfig({ enabled: false });
  kernel.db.exec("DELETE FROM agents");
  kernel.runtime.registerAgent({ id: "member", name: "member", role: "member", adapter: "mock", status: "idle", capabilities: [] });
  const server = createHttpServer(kernel, { humanToken });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    kernel.close();
  });
  const status = async (route: string, headers: Record<string, string> = {}, method = "GET", body?: object) => {
    const res = await fetch(baseUrl + route, {
      method,
      headers: { "Content-Type": "application/json", ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = (await res.json()) as { code?: string };
    return { status: res.status, code: data.code };
  };
  return { kernel, status };
}

test("with a human token, the person's requests must carry it", async (t) => {
  const { status } = await setup(t, TOKEN);
  assert.deepEqual(await status("/api/board"), { status: 401, code: "HUMAN_TOKEN_REQUIRED" });
  assert.equal((await status("/api/board", { "X-Keel-Human-Token": "b".repeat(64) })).status, 401);
  assert.equal((await status("/api/board", { "X-Keel-Human-Token": "short" })).status, 401);
  assert.equal(
    (await status("/api/config/autonomy", {}, "PATCH", { budget: { maxRuns: 0 } })).status,
    401,
    "a page without the token cannot change the budget",
  );
  assert.equal((await status("/api/board", { "X-Keel-Human-Token": TOKEN })).status, 200);
  assert.equal((await status("/api/board", { Authorization: `Bearer ${TOKEN}` })).status, 200);
  assert.equal((await status("/api/health")).status, 200, "health checks stay open");
});

test("with a human token, members still get in with their run token", async (t) => {
  const { kernel } = await setup(t, TOKEN);
  const item = kernel.board.createItem({ zone: "tasks", kind: "task", title: "Look", summary: "", author: "human-owner" });
  kernel.runtime.assignItem(item.id, "member");
  await kernel.runtime.waitIdle();
  const [run] = kernel.runtime.listRuns({ itemId: item.id });
  assert.match(String(kernel.runtime.getRun(run!.runId)?.output), /board 200/);
});

test("without a human token, requests without a run token count as the person", async (t) => {
  const { status } = await setup(t);
  assert.equal((await status("/api/board")).status, 200);
});

test("the human token is written where the web server looks, readable as plain text", (t) => {
  const file = path.join(os.tmpdir(), `keel-human-token-${process.pid}-${Date.now()}`);
  const before = process.env.KEEL_HUMAN_TOKEN_FILE;
  process.env.KEEL_HUMAN_TOKEN_FILE = file;
  t.after(() => {
    if (before === undefined) delete process.env.KEEL_HUMAN_TOKEN_FILE;
    else process.env.KEEL_HUMAN_TOKEN_FILE = before;
    fs.rmSync(file, { force: true });
  });
  const first = prepareHumanToken(4318);
  const second = prepareHumanToken(4318);
  assert.equal(first.file, file);
  assert.equal(fs.readFileSync(file, "utf8"), second.token);
  assert.notEqual(first.token, second.token, "each start gets a fresh token");
  assert.match(first.token, /^[0-9a-f]{64}$/);
});
