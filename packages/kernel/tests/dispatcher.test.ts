import assert from "node:assert/strict";
import test from "node:test";
import { createKernel } from "../src/kernel.ts";
import { JsonlStreamParser } from "../src/infrastructure/jsonl-stream.ts";
import { parseAgyEvents, parseDshEvents, parsePiEvents } from "../src/adapters/extra-harnesses.ts";

test("MailAutoWakeDispatcher wakes target agent and trips circuit breaker at maxAutoWakeHops", async () => {
  const woken: string[] = [];
  const kernel = createKernel(
    { dbPath: ":memory:" },
    {
      autoWake: true,
      maxAutoWakeHops: 2,
      mockHandler: (agent, packet) => {
        woken.push(`${agent.id}:${packet.prompt}`);
        return `ack from ${agent.id}`;
      },
    },
  );

  try {
    kernel.runtime.registerAgent({
      id: "mock-peer",
      name: "Mock Peer",
      adapter: "mock",
      role: "member",
      capabilities: ["coding"],
      status: "idle",
    });

    const task = kernel.board.createItem({
      zone: "tasks",
      kind: "design",
      title: "验证自动唤醒",
      summary: "测试邮件触发唤醒与熔断",
      author: "chenglin",
    });

    // Hop 0 wakes mock-peer
    kernel.board.sendMail({
      from: "codex-member",
      to: "mock-peer",
      subject: "请评审切片",
      body: "帮我看一眼边界条件",
      refItemId: task.id,
      hop: 0,
    });
    await kernel.dispatcher.waitIdle();
    assert.equal(woken.length, 1);
    assert.match(woken[0] ?? "", /请评审切片/);

    // Hop 2 hits circuit breaker -> flags blocked -> secretary opens briefing automatically
    kernel.board.sendMail({
      from: "codex-member",
      to: "mock-peer",
      subject: "反复拉扯",
      body: "第 3 轮争论",
      refItemId: task.id,
      hop: 2,
    });
    await kernel.dispatcher.waitIdle();
    assert.equal(woken.length, 1);

    const briefings = kernel.secretary.listBriefings("open");
    assert.equal(briefings.length, 1);
    assert.equal(briefings[0]?.triggerKind, "task.blocked");
    assert.match(briefings[0]?.summary ?? "", /熔断/);
  } finally {
    kernel.close();
  }
});

test("extra harness parsers handle agy, dsh, and pi JSONL protocols", () => {
  const agyParser = new JsonlStreamParser();
  const agyOut = parseAgyEvents(
    agyParser.push(
      Buffer.from(
        [
          '{"event":"step_update","step_update":{"conversation_id":"conv_agy_01","step_type":"agent_response","text_delta":"AGY_OK"}}',
          '{"event":"result","result":{"conversation_id":"conv_agy_01","status":"SUCCESS","response":"AGY_OK\\n"}}',
        ].join("\n") + "\n",
      ),
    ),
  );
  assert.equal(agyOut.sessionId, "conv_agy_01");
  assert.equal(agyOut.finalMessage, "AGY_OK");
  assert.equal(agyOut.done, true);

  const dshParser = new JsonlStreamParser();
  const dshOut = parseDshEvents(
    dshParser.push(
      Buffer.from(
        [
          '{"type":"session.started","sessionId":"session-dsh-99"}',
          '{"type":"final_message","text":"DSH_OK"}',
          '{"type":"run.completed"}',
        ].join("\n") + "\n",
      ),
    ),
  );
  assert.equal(dshOut.sessionId, "session-dsh-99");
  assert.equal(dshOut.finalMessage, "DSH_OK");
  assert.equal(dshOut.done, true);

  const piParser = new JsonlStreamParser();
  const piOut = parsePiEvents(
    piParser.push(
      Buffer.from(
        [
          '{"type":"session","id":"11111111-2222-3333-4444-555555555555"}',
          '{"type":"message_end","message":{"stopReason":"error","errorMessage":"rate limit"}}',
          '{"type":"agent_end","willRetry":true}',
          '{"type":"message_end","message":{"stopReason":"stop","content":[{"type":"text","text":"PI_OK"}]}}',
          '{"type":"agent_settled"}',
        ].join("\n") + "\n",
      ),
    ),
  );
  assert.equal(piOut.sessionId, "11111111-2222-3333-4444-555555555555");
  assert.equal(piOut.finalMessage, "PI_OK");
  assert.equal(piOut.done, true);
  assert.equal(piOut.reportedError, null);
});
