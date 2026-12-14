import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createKernel } from "../src/kernel.ts";
import { MAX_STORED_RUN_TEXT, storedRunText } from "../src/services/run-output.ts";

const fakeKey = "sk-test-run-record-not-real-5678";

function withHostSecret(t: TestContext): void {
  const previous = process.env.EXAMPLE_PROVIDER_API_KEY;
  process.env.EXAMPLE_PROVIDER_API_KEY = fakeKey;
  t.after(() => {
    if (previous === undefined) delete process.env.EXAMPLE_PROVIDER_API_KEY;
    else process.env.EXAMPLE_PROVIDER_API_KEY = previous;
  });
}

function setup(t: TestContext, reply: (prompt: string) => string) {
  const kernel = createKernel({ dbPath: ":memory:" }, {
    autoWake: false,
    mockHandler: async (_, packet) => reply(packet.prompt),
  });
  t.after(() => kernel.close());
  kernel.worktree.updateConfig({ enabled: false });
  kernel.db.exec("DELETE FROM agents");
  kernel.runtime.registerAgent({ id: "worker", name: "worker", role: "member", adapter: "mock", capabilities: [], status: "idle" });
  return kernel;
}

function storedRow(kernel: ReturnType<typeof createKernel>, runId: string) {
  return kernel.db.prepare("SELECT prompt, output, summary FROM runs WHERE id = ?").get(runId) as
    { prompt: string; output: string; summary: string };
}

test("run records hide host secrets in the prompt and the output", async (t) => {
  withHostSecret(t);
  const kernel = setup(t, (prompt) => `echo back: ${prompt}`);
  const result = await kernel.runtime.invokeAgent("worker", `use ${fakeKey} please`);
  assert.equal(result.ok, true);
  const row = storedRow(kernel, result.runId);
  for (const text of [row.prompt, row.output, row.summary]) {
    assert.ok(!text.includes(fakeKey), text);
  }
  assert.match(row.output, /\[已隐藏\]/);
});

test("very long run output keeps its beginning and end and says how much was left out", async (t) => {
  const body = "x".repeat(MAX_STORED_RUN_TEXT * 2);
  const kernel = setup(t, () => `START-${body}-END`);
  const result = await kernel.runtime.invokeAgent("worker", "go");
  const { output } = storedRow(kernel, result.runId);
  assert.ok(output.length < MAX_STORED_RUN_TEXT + 100, `stored ${output.length} chars`);
  assert.ok(output.startsWith("START-"));
  assert.ok(output.endsWith("-END"));
  const omitted = MAX_STORED_RUN_TEXT * 2 + "START--END".length - MAX_STORED_RUN_TEXT;
  assert.match(output, new RegExp(`中间省略了 ${omitted} 字`));
});

test("short text is stored as it is", () => {
  assert.equal(storedRunText("plain result"), "plain result");
});
