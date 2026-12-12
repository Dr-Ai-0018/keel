import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
import { JsonlStreamParser } from "../src/infrastructure/jsonl-stream.ts";
import { parseClaudeEvents, parseCodexEvents } from "../src/adapters/cli-harness.ts";
import { extractAgyStreamText, parseAgyEvents } from "../src/adapters/extra-harnesses.ts";
import { DEFAULT_AGENTS, loadAgentsConfig } from "../src/config/agents.ts";
import { createHttpServer } from "../src/api/server.ts";
import { createKernel } from "../src/kernel.ts";

test("JsonlStreamParser decodes multi-byte UTF-8 across chunk boundaries and drops oversized lines", () => {
  const parser = new JsonlStreamParser(128);
  const chinesePayload = Buffer.from('{"type":"msg","text":"调度助手和项目成员"}\n', "utf8");

  // Split right in the middle of a 3-byte UTF-8 Chinese character
  const part1 = chinesePayload.subarray(0, 23);
  const part2 = chinesePayload.subarray(23);

  assert.equal(parser.push(part1).length, 0);
  const events = parser.push(part2);
  assert.equal(events.length, 1);
  assert.equal(events[0]?.parsed?.text, "调度助手和项目成员");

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

test("extractAgyStreamText summarizes tool calls, results, and agent text while skipping empty frames", () => {
  assert.equal(
    extractAgyStreamText({
      event: "init",
      conversation_id: "conv_1",
      init: { cwd: "E:\\Tianqing\\Projects\\Keel", permission_mode: "always-proceed" },
    }),
    undefined,
  );
  assert.equal(
    extractAgyStreamText({
      event: "step_update",
      step_update: { step_index: 0, state: "DONE", step_type: "user_input" },
    }),
    undefined,
  );
  assert.equal(
    extractAgyStreamText({
      event: "step_update",
      step_update: { step_index: 1, state: "DONE", step_type: "agent_response", duration_seconds: 1.2 },
    }),
    undefined,
  );
  assert.equal(
    extractAgyStreamText({
      event: "step_update",
      step_update: { step_index: 3, state: "DONE", step_type: "agent_response", text_delta: "\n" },
    }),
    undefined,
  );

  assert.equal(
    extractAgyStreamText({
      event: "step_update",
      step_update: {
        step_index: 2,
        state: "ACTIVE",
        step_type: "tool",
        tool_name: "run_command",
        tool_info: { name: "run_command", parameters: { CommandLine: "keel submit \"done\"" } },
      },
    }),
    '[tool] run_command: keel submit "done"',
  );

  assert.equal(
    extractAgyStreamText({
      event: "step_update",
      step_update: {
        step_index: 2,
        state: "DONE",
        step_type: "tool",
        tool_name: "run_command",
        tool_info: {
          name: "run_command",
          parameters: { CommandLine: "echo AGY_PROBE_OK" },
          output: "Command exited with code 0.\n\nCommand output:\nAGY_PROBE_OK\r\n",
        },
      },
    }),
    "[tool:done] run_command: Command exited with code 0. Command output: AGY_PROBE_OK",
  );

  assert.equal(
    extractAgyStreamText({
      event: "step_update",
      step_update: {
        step_index: 4,
        state: "ACTIVE",
        step_type: "tool",
        tool_name: "write_to_file",
        tool_info: { name: "write_to_file", parameters: { TargetFile: "src/foo.ts", CodeContent: "export const a = 1;" } },
      },
    }),
    "[tool] write_to_file: src/foo.ts",
  );

  assert.equal(
    extractAgyStreamText({
      event: "step_update",
      step_update: {
        step_index: 5,
        state: "DONE",
        step_type: "tool",
        tool_name: "run_command",
        tool_info: { name: "run_command", error: "Permission denied" },
      },
    }),
    "[tool:error] run_command: Permission denied",
  );

  assert.equal(
    extractAgyStreamText({
      event: "step_update",
      step_update: { step_index: 6, state: "ACTIVE", step_type: "agent_response", text_delta: "已提交完成" },
    }),
    "已提交完成",
  );

  assert.equal(
    extractAgyStreamText({
      event: "result",
      result: { conversation_id: "conv_1", status: "SUCCESS", response: "DONE\n" },
    }),
    "DONE",
  );
});

test("parseAgyEvents extracts top-level init conversation_id and agy-member enables dangerously-skip-permissions", () => {
  const parser = new JsonlStreamParser();
  const lines = [
    '{"event":"init","conversation_id":"conv_top_123","init":{"cwd":"E:\\\\Tianqing\\\\Projects\\\\Keel","permission_mode":"always-proceed"}}',
    '{"event":"step_update","step_update":{"step_index":1,"state":"ACTIVE","step_type":"agent_response","text_delta":"DONE"}}',
    '{"event":"result","result":{"conversation_id":"conv_top_123","status":"SUCCESS","response":"DONE\\n","usage":{"input_tokens":100,"output_tokens":20}}}',
  ].join("\n");
  const outcome = parseAgyEvents([...parser.push(Buffer.from(lines, "utf8")), ...parser.flush()]);
  assert.equal(outcome.sessionId, "conv_top_123");
  assert.equal(outcome.finalMessage, "DONE");
  assert.equal(outcome.done, true);
  assert.equal(outcome.reportedError, null);
  assert.equal(outcome.usage?.inputTokens, 100);
  assert.equal(outcome.usage?.outputTokens, 20);

  const defaultAgy = DEFAULT_AGENTS.find((a) => a.id === "agy-member");
  assert.ok(defaultAgy?.extraArgs?.includes("--dangerously-skip-permissions"));

  const projectAgy = loadAgentsConfig(path.resolve(import.meta.dirname, "../../../keel.agents.json"), 60_000).find(
    (a) => a.id === "agy-member",
  );
  assert.ok(projectAgy?.extraArgs?.includes("--dangerously-skip-permissions"));
});

test("keel CLI authenticates via KEEL_RUN_FILE when KEEL_RUN_TOKEN is scrubbed, and kernel cleans up the file", async () => {
  const cliEntry = path.resolve(import.meta.dirname, "../src/cli/index.ts");
  let observedRunFile = "";

  const kernel = createKernel(
    { dbPath: ":memory:", port: 0 },
    {
      mockHandler: async (_agent, _packet, options) => {
        const env = options.envOverrides ?? {};
        observedRunFile = env.KEEL_RUN_FILE ?? "";
        assert.ok(observedRunFile && fs.existsSync(observedRunFile), "KEEL_RUN_FILE should exist during run");

        // Simulate dsh's scrubbedParentEnv() stripping any env var matching /KEY|PASSWORD|SECRET|TOKEN/i
        const scrubbedEnv: NodeJS.ProcessEnv = { ...process.env, ...env };
        delete scrubbedEnv.KEEL_RUN_TOKEN;

        const { stdout } = await execFileAsync(process.execPath, [cliEntry, "submit", "Submitted via KEEL_RUN_FILE"], {
          env: scrubbedEnv,
          encoding: "utf8",
        });
        const parsed = JSON.parse(stdout) as { item?: { ownerState?: string } };
        assert.equal(parsed.item?.ownerState, "reviewing");
        return { output: "Done via CLI" };
      },
    },
  );
  const server = createHttpServer(kernel);

  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    kernel.runtime.setKeelUrl(`http://127.0.0.1:${addr.port}`);
    kernel.runtime.registerAgent({
      id: "scrubbed-worker",
      name: "Scrubbed Worker",
      adapter: "mock",
      role: "member",
      capabilities: ["test"],
      status: "idle",
    });

    const item = kernel.board.createItem({
      zone: "slices",
      kind: "task",
      author: "human-owner",
      title: "Test KEEL_RUN_FILE fallback",
      summary: "Verify keel submit works without KEEL_RUN_TOKEN",
    });
    kernel.board.claimOwner(item.id, "scrubbed-worker");

    const res = await kernel.runtime.invokeAgent("scrubbed-worker", "Run keel submit", { sliceId: item.id });
    assert.equal(res.ok, true, res.error);
    assert.equal(kernel.board.getItem(item.id)?.ownerState, "reviewing");
    assert.equal(fs.existsSync(observedRunFile), false, "KEEL_RUN_FILE should be deleted after run finishes");

    // Also verify `keel review approve` works via KEEL_RUN_FILE without KEEL_RUN_TOKEN
    const reviewKernel = createKernel(
      { dbPath: ":memory:", port: 0 },
      {
        mockHandler: async (_agent, _packet, options) => {
          const env = options.envOverrides ?? {};
          const scrubbedEnv: NodeJS.ProcessEnv = { ...process.env, ...env };
          delete scrubbedEnv.KEEL_RUN_TOKEN;
          const { stdout } = await execFileAsync(process.execPath, [cliEntry, "review", "approve", "LGTM via KEEL_RUN_FILE"], {
            env: scrubbedEnv,
            encoding: "utf8",
          });
          const parsed = JSON.parse(stdout) as { item?: { status?: string } };
          assert.equal(parsed.item?.status, "resolved");
          return { output: "Reviewed via CLI" };
        },
      },
    );
    const reviewServer = createHttpServer(reviewKernel);
    try {
      await new Promise<void>((resolve) => reviewServer.listen(0, "127.0.0.1", () => resolve()));
      const rAddr = reviewServer.address();
      assert.ok(rAddr && typeof rAddr === "object");
      reviewKernel.runtime.setKeelUrl(`http://127.0.0.1:${rAddr.port}`);
      reviewKernel.runtime.registerAgent({
        id: "scrubbed-reviewer",
        name: "Scrubbed Reviewer",
        adapter: "mock",
        role: "member",
        capabilities: ["review"],
        status: "idle",
      });
      const rItem = reviewKernel.board.createItem({
        zone: "slices",
        kind: "task",
        author: "human-owner",
        title: "Review via KEEL_RUN_FILE",
        summary: "Verify keel review works without KEEL_RUN_TOKEN",
        payload: { autonomy: { review: "peer" } },
      });
      reviewKernel.board.claimOwner(rItem.id, "codex-member");
      reviewKernel.board.submitItem(rItem.id, "codex-member", "Submitted");
      const rRes = await reviewKernel.runtime.invokeAgent("scrubbed-reviewer", "Run keel review", {
        sliceId: rItem.id,
        purpose: "review",
        reviewItemId: rItem.id,
      });
      assert.equal(rRes.ok, true, rRes.error);
      assert.equal(reviewKernel.board.getItem(rItem.id)?.status, "resolved");
    } finally {
      await new Promise<void>((resolve) => reviewServer.close(() => resolve()));
      reviewKernel.close();
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    kernel.close();
  }
});
