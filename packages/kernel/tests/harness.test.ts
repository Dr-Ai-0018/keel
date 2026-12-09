import assert from "node:assert/strict";
import test from "node:test";
import { JsonlStreamParser } from "../src/infrastructure/jsonl-stream.ts";
import { parseClaudeEvents, parseCodexEvents } from "../src/adapters/cli-harness.ts";
import { createKernel } from "../src/kernel.ts";

test("JsonlStreamParser decodes multi-byte UTF-8 across chunk boundaries and drops oversized lines", () => {
  const parser = new JsonlStreamParser(128);
  const chinesePayload = Buffer.from('{"type":"msg","text":"天晴小秘书和程林"}\n', "utf8");

  // Split right in the middle of a 3-byte UTF-8 Chinese character
  const part1 = chinesePayload.subarray(0, 23);
  const part2 = chinesePayload.subarray(23);

  assert.equal(parser.push(part1).length, 0);
  const events = parser.push(part2);
  assert.equal(events.length, 1);
  assert.equal(events[0]?.parsed?.text, "天晴小秘书和程林");

  // Oversized line is safely skipped without breaking the next valid line
  const oversized = Buffer.from(`{"blob":"${"x".repeat(200)}"}\n{"ok":true}\n`, "utf8");
  const afterOverflow = parser.push(oversized);
  assert.equal(afterOverflow.length, 1);
  assert.equal(afterOverflow[0]?.parsed?.ok, true);
});

test("parseCodexEvents extracts thread_id, agent_message, and terminal status", () => {
  const parser = new JsonlStreamParser();
  const lines = [
    '{"type":"thread.started","thread_id":"thr_abc123"}',
    '{"type":"item.completed","item":{"type":"agent_message","text":"KEEL_PING_OK"}}',
    '{"type":"turn.completed"}',
  ].join("\n");
  const events = [...parser.push(Buffer.from(lines, "utf8")), ...parser.flush()];
  const outcome = parseCodexEvents(events);
  assert.equal(outcome.sessionId, "thr_abc123");
  assert.equal(outcome.finalMessage, "KEEL_PING_OK");
  assert.equal(outcome.done, true);
  assert.equal(outcome.reportedError, null);
});

test("parseClaudeEvents only accepts session_id from system/init and ignores throwaway error session_id", () => {
  const parser = new JsonlStreamParser();
  const errorWithoutInit = Buffer.from(
    '{"type":"result","subtype":"error_during_execution","is_error":true,"session_id":"throwaway_999","result":"Session not found"}\n',
    "utf8",
  );
  const badOutcome = parseClaudeEvents(parser.push(errorWithoutInit));
  assert.equal(badOutcome.sessionId, undefined);
  assert.equal(badOutcome.done, true);
  assert.match(badOutcome.reportedError ?? "", /Session not found/);

  const goodStream = Buffer.from(
    [
      '{"type":"system","subtype":"init","session_id":"sess_real_001"}',
      '{"type":"assistant","message":{"content":[{"type":"text","text":"CLAUDE_OK"}]}}',
      '{"type":"result","subtype":"success","is_error":false,"result":"CLAUDE_OK"}',
    ].join("\n") + "\n",
    "utf8",
  );
  const goodOutcome = parseClaudeEvents(parser.push(goodStream));
  assert.equal(goodOutcome.sessionId, "sess_real_001");
  assert.equal(goodOutcome.finalMessage, "CLAUDE_OK");
  assert.equal(goodOutcome.done, true);
  assert.equal(goodOutcome.reportedError, null);
});

test("RuntimeService rejects concurrent runs on the same session and catches session ID mismatch", async () => {
  let releaseFirst!: () => void;
  const firstDone = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });

  const kernel = createKernel(
    { dbPath: ":memory:" },
    {
      mockHandler: async (_agent, packet, options) => {
        if (packet.prompt === "slow") {
          await firstDone;
          return { output: "done", sessionId: options.resumeSessionId };
        }
        return { output: "wrong-session", sessionId: "sess_other" };
      },
    },
  );

  try {
    kernel.runtime.registerAgent({
      id: "mock-worker",
      name: "Mock Worker",
      adapter: "mock",
      role: "member",
      capabilities: ["test"],
      status: "idle",
    });

    const p1 = kernel.runtime.invokeAgent("mock-worker", "slow", { resumeSessionId: "sess_lock_1" });
    await assert.rejects(
      () => kernel.runtime.invokeAgent("mock-worker", "slow", { resumeSessionId: "sess_lock_1" }),
      /already has an active run/,
    );
    releaseFirst();
    const r1 = await p1;
    assert.equal(r1.ok, true);

    const mismatch = await kernel.runtime.invokeAgent("mock-worker", "mismatch", {
      resumeSessionId: "sess_expected",
    });
    assert.equal(mismatch.ok, false);
    assert.match(mismatch.error ?? "", /Session ID mismatch/);
  } finally {
    kernel.close();
  }
});
