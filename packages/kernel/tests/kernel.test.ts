import assert from "node:assert/strict";
import test from "node:test";
import type { AddressInfo } from "node:net";
import { createKernel } from "../src/kernel.ts";
import { createHttpServer } from "../src/api/server.ts";

test("blackboard enforces single-owner slices, append-only ledger, and sovereign override loop", async () => {
  const kernel = createKernel({ dbPath: ":memory:" });
  try {
    // 1. Intent set and superseded history preserved
    const intent1 = kernel.board.setIntent("chenglin", "初版构想", "先验证多模型协同");
    const intent2 = kernel.board.setIntent("chenglin", "Keel 核心构想", "项目目标、任务调度和成员协作");
    assert.equal(kernel.board.getActiveIntent()?.id, intent2.id);
    assert.equal(kernel.board.getItem(intent1.id)?.status, "superseded");
    assert.equal(kernel.board.getItem(intent1.id)?.supersededBy, intent2.id);

    // 2. Single-owner slice lock
    const task = kernel.board.createItem({
      zone: "tasks",
      kind: "design",
      title: "设计事件总线",
      summary: "支持定向邮箱和按事件唤醒",
      author: "chenglin",
    });
    kernel.board.claimOwner(task.id, "codex-member", "editing");
    assert.throws(() => kernel.board.claimOwner(task.id, "claude-member", "editing"), /already owned/);
    kernel.board.releaseOwner(task.id, "codex-member", "done");
    kernel.board.claimOwner(task.id, "claude-member", "reviewing");

    // 3. Divergence triggers fixed secretary briefing automatically
    const divergence = kernel.board.openDivergence(
      "codex-member",
      "项目看板通信机制选型",
      "Codex 与 Claude 对 Agent 回写项目看板方式存在分歧",
      [
        { id: "opt-http", proposedBy: "codex-member", label: "HTTP + 超薄 CLI", rationale: "跨语言 Worker 友好" },
        { id: "opt-json", proposedBy: "claude-member", label: "stdout JSON 解析", rationale: "零网络接口" },
      ],
    );
    const openBriefings = kernel.secretary.listBriefings("open");
    assert.equal(openBriefings.length, 1);
    assert.equal(openBriefings[0]?.refItemId, divergence.id);

    // 4. Human sovereign override creates experiment task while preserving opposition
    const decision = await kernel.secretary.applySovereignDecision({
      divergenceId: divergence.id,
      action: "override_experiment",
      actor: "chenglin",
      note: "我听懂两边顾虑了，先拿 HTTP + CLI 做一版最小实验验证体验",
    });
    assert.equal(decision.divergence.status, "resolved");
    assert.ok(decision.experimentTask);
    assert.equal(kernel.secretary.listBriefings("open").length, 0);
    assert.equal(kernel.secretary.listBriefings("handled").length, 1);

    // 5. Direct mail + focused context packet + Mock adapter invoke
    kernel.runtime.registerAgent({
      id: "mock-researcher",
      name: "Mock Researcher",
      adapter: "mock",
      role: "member",
      capabilities: ["research"],
      status: "idle",
    });
    kernel.board.sendMail({
      from: "codex-member",
      to: "mock-researcher",
      subject: "请看实验任务",
      body: "帮我核对一下 WAL 并发延迟",
      refItemId: decision.experimentTask.id,
    });
    const run = await kernel.runtime.invokeAgent("mock-researcher", "输出核对结论", {
      sliceId: decision.experimentTask.id,
    });
    assert.equal(run.ok, true);
    assert.match(run.output, /Keel 核心构想/);
    assert.match(run.output, /inbox=1/);

    // 6. Proposal slot for bottom-up evolution
    const proposal = kernel.board.createItem({
      zone: "proposals",
      kind: "governance_proposal",
      title: "设立 Token 厨师岗位",
      summary: "每天补充高质量数学与文学语料",
      author: "deepseek-member",
    });
    assert.equal(proposal.zone, "proposals");

    // 7. Append-only ledger captures full sequence
    const events = kernel.board.listEvents(0, 100);
    assert.ok(events.some((e) => e.kind === "divergence.opened"));
    assert.ok(events.some((e) => e.kind === "briefing.created"));
    assert.ok(events.some((e) => e.kind === "sovereign.decided"));
    assert.ok(events.some((e) => e.kind === "proposal.submitted"));
  } finally {
    kernel.close();
  }
});

test("HTTP gateway exposes health, board, briefings, and sovereign endpoints", async () => {
  const kernel = createKernel({ dbPath: ":memory:", port: 0 });
  const server = createHttpServer(kernel);

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const health = await fetch(`${baseUrl}/api/health`).then((r) => r.json() as Promise<{ ok: boolean; demo: boolean }>);
    assert.equal(health.ok, true);
    assert.equal(health.demo, false);

    const intentRes = await fetch(`${baseUrl}/api/intent`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "API 测试构想", summary: "验证前后端契约" }),
    });
    assert.equal(intentRes.status, 201);

    const board = (await fetch(`${baseUrl}/api/board?zone=intent`).then((r) => r.json())) as {
      items: Array<{ title: string }>;
    };
    assert.equal(board.items.length, 1);
    assert.equal(board.items[0]?.title, "API 测试构想");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    kernel.close();
  }
});
