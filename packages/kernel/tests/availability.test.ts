import assert from "node:assert/strict";
import test from "node:test";
import { parseDshEvents, parsePiEvents } from "../src/adapters/extra-harnesses.ts";
import { cliFailure, parseClaudeEvents, parseCodexEvents } from "../src/adapters/cli-harness.ts";
import { createKernel } from "../src/kernel.ts";
import { environmentIssue } from "../src/services/availability.ts";

const login = "Failed to authenticate: this login reached its time limit and cannot be renewed. Run `claude auth login`...";
const unsupported = "The '<model>' model is not supported when using Codex with a ChatGPT account";
const missingKey = "No API key found for the selected model";

for (const [tool, diagnostic, expected] of [
  ["Claude", login, "login"], ["Codex", unsupported, "config"], ["Pi", missingKey, "key"],
  ["Grok", "Not signed in", "login"], ["DSH", "MISSING_CREDENTIAL", "key"],
  ["Pi", "HTTP 429 Too Many Requests", "rateLimit"], ["Grok", "rate limit exceeded", "rateLimit"],
  ["Codex", "connect ECONNREFUSED", "network"], ["Claude", "getaddrinfo ENOTFOUND", "network"],
  ["Codex", "HTTP 401 Unauthorized", "login"], ["Claude", "HTTP 500 Internal Server Error", "server"],
] as const) {
  test(`${tool} reports ${diagnostic} as ${expected}`, () => {
    assert.equal(environmentIssue(new Error(`${tool} CLI protocol failure (exit=1): ${diagnostic}`)), expected);
  });
}

test("task diagnostics do not pause a member even when a CLI forwards them", () => {
  for (const output of [
    "assertion failed: expected 200 but got 401 Unauthorized", "tests failed: HTTP 500 Internal Server Error",
    "npm test: sh: helper: command not found", "build failed\nHTTP 401", "failed case: 429 rate limit",
    "unit test: connect ECONNREFUSED", "snapshot contains No API key found for the selected model",
    "500 assertions passed", "401 is the expected result", "Error: 500 tests failed",
  ]) {
    assert.equal(environmentIssue(new Error(output)), undefined, output);
    assert.equal(environmentIssue(new Error(`Claude CLI protocol failure (exit=1): ${output}`)), undefined, output);
  }
});

test("an interrupted task read is not a service outage without a CLI diagnostic", () => {
  assert.equal(environmentIssue(new Error("read ECONNRESET")), undefined);
  assert.equal(environmentIssue(cliFailure("Grok", { exitCode: 1, stderr: "read ECONNRESET" }, null, "empty output")), "network");
  assert.equal(environmentIssue(new Error("Codex CLI protocol failure (exit=1): spawn npm ENOENT")), undefined);
});

test("only protocol errors carry service diagnostics, not tool results", () => {
  const event = (parsed: Record<string, unknown>) => ({ raw: JSON.stringify(parsed), parsed });
  assert.equal(parseClaudeEvents([event({ type: "result", is_error: true, result: login })]).reportedError, login);
  assert.equal(parseCodexEvents([event({ type: "turn.failed", error: { message: unsupported } })]).reportedError, unsupported);
  assert.equal(parsePiEvents([event({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: missingKey } })]).reportedError, missingKey);
  assert.equal(parseDshEvents([event({ type: "error", error: { code: "MISSING_CREDENTIAL" } })]).reportedError, "MISSING_CREDENTIAL");
  assert.equal(parseClaudeEvents([event({ type: "error", error: { message: "Not signed in" } })]).reportedError, "Not signed in");
  assert.equal(parseDshEvents([event({ type: "tool.failed", error: "HTTP 500" })]).reportedError, null);
  assert.equal(parsePiEvents([event({ type: "message_end", message: { role: "toolResult", stopReason: "error", errorMessage: "HTTP 401" } })]).reportedError, null);
});

test("a missing terminal event does not turn incidental stderr into an exit error", () => {
  const run = { exitCode: 0, stderr: "HTTP 500 Internal Server Error" };
  assert.equal(environmentIssue(cliFailure("Pi", run, null, "missing final message")), undefined);
  assert.equal(environmentIssue(cliFailure("Pi", { ...run, exitCode: 1 }, null, "missing final message")), "server");
  assert.equal(environmentIssue(cliFailure("Pi", run, missingKey, "missing final message")), "key");
});

test("only adapter failures can pause a member and model errors suggest a configuration change", async context => {
  const kernel = createKernel({ dbPath: ":memory:" }, { autoWake: false, mockHandler: () => {
    throw new Error(`Codex CLI protocol failure (exit=1): ${unsupported}`);
  } });
  context.after(() => kernel.close());
  const { runtime } = kernel;
  runtime.registerAgent({ id: "writer", name: "writer", role: "member", adapter: "mock", capabilities: [], status: "idle" });
  const stub = context.mock.method(runtime, "buildContextPacket", () => { throw new Error("HTTP 500 Internal Server Error"); });
  await runtime.enqueueRun("writer", "setup").done;
  assert.ok(!runtime.getAgent("writer")?.unavailable);
  stub.mock.restore();
  const result = await runtime.enqueueRun("writer", "check").done;
  assert.equal(runtime.getAgent("writer")?.unavailable?.reason, "config");
  assert.match(result.error ?? "", /模型.*启动方式/);
});
