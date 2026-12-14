import assert from "node:assert/strict";
import test from "node:test";
import type { AddressInfo } from "node:net";
import { createKernel } from "../src/kernel.ts";
import { createHttpServer } from "../src/api/server.ts";
import { parseKeelResultBlock, truncateSummary } from "../src/services/result-block.ts";
import { buildSafeEnv } from "../src/infrastructure/process-runner.ts";
import { ensureKeelCliBinDir } from "../src/infrastructure/keel-bin.ts";
import { parseClaudeEvents, parseCodexEvents } from "../src/adapters/cli-harness.ts";
import { JsonlStreamParser } from "../src/infrastructure/jsonl-stream.ts";

test("core loop: assign -> token writeback -> review changes (session resume) -> approve resolved", async () => {
  const seenSessions: Array<string | undefined> = [];
  let attempt = 0;

  const kernel = createKernel(
    { dbPath: ":memory:", port: 0 },
    {
      autoWake: false,
      mockHandler: async (_agent, packet, options) => {
        attempt += 1;
        seenSessions.push(options.resumeSessionId);
        const url = options.envOverrides?.KEEL_URL;
        const token = options.envOverrides?.KEEL_RUN_TOKEN;
        const runId = options.envOverrides?.KEEL_RUN_ID;
        assert.ok(url && token && runId, "KEEL_URL, KEEL_RUN_TOKEN, KEEL_RUN_ID must be injected");

        const authHeaders = {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        };

        // 1. Report progress
        const progRes = await fetch(`${url}/api/runs/${runId}/progress`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ text: `Working attempt #${attempt}` }),
        });
        assert.equal(progRes.status, 200);

        // 2. Agent token must NOT be allowed to review or decide
        const forbiddenReview = await fetch(`${url}/api/items/${packet.slice!.id}/review`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ verdict: "approve" }),
        });
        assert.equal(forbiddenReview.status, 403);

        if (attempt === 1) {
          // Attach artifact and create a subtask
          const artRes = await fetch(`${url}/api/runs/${runId}/artifacts`, {
            method: "POST",
            headers: authHeaders,
            body: JSON.stringify({ title: "Initial draft", kind: "doc", body: "v1 draft" }),
          });
          assert.equal(artRes.status, 201);

          const subRes = await fetch(`${url}/api/runs/${runId}/subtasks`, {
            method: "POST",
            headers: authHeaders,
            body: JSON.stringify({ title: "Follow-up edge case", body: "Needs human approval first" }),
          });
          assert.equal(subRes.status, 201);
        }

        // 3. Submit via token
        const submtRes = await fetch(`${url}/api/runs/${runId}/submit`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ summary: `Submitted attempt #${attempt}` }),
        });
        assert.equal(submtRes.status, 200);

        return { output: `Completed attempt #${attempt}`, sessionId: "sess_fixed_01" };
      },
    },
  );

  kernel.runtime.registerAgent({
    id: "mock-worker",
    name: "Mock Worker",
    adapter: "mock",
    role: "member",
    capabilities: ["coding"],
    status: "idle",
  });

  const server = createHttpServer(kernel);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // Create task via HTTP with keel metadata
    const createRes = await fetch(`${baseUrl}/api/board/items`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        zone: "tasks",
        kind: "task",
        title: "Implement core loop",
        summary: "Test end-to-end assign and review",
        payload: { keel: { order: 1 } },
      }),
    });
    assert.equal(createRes.status, 201);
    const { item: task } = (await createRes.json()) as { item: { id: string } };

    // Assign task -> async 202
    const assignRes = await fetch(`${baseUrl}/api/items/${task.id}/assign`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ agentId: "mock-worker" }),
    });
    assert.equal(assignRes.status, 202);
    const assigned = (await assignRes.json()) as { runId: string; queued: boolean };
    assert.equal(assigned.queued, false);

    await kernel.runtime.waitIdle();

    // Card should now be reviewing (not resolved!)
    const afterSubmit = kernel.board.getItem(task.id)!;
    assert.equal(afterSubmit.ownerState, "reviewing");
    assert.equal(afterSubmit.status, "active");

    // Check GET /api/runs and GET /api/runs/:runId
    const runsList = (await fetch(`${baseUrl}/api/runs?itemId=${task.id}`).then((r) => r.json())) as {
      runs: Array<{ runId: string; state: string; submitted: boolean }>;
    };
    assert.equal(runsList.runs.length, 1);
    assert.equal(runsList.runs[0]?.state, "finished");
    assert.equal(runsList.runs[0]?.submitted, true);

    const runDetail = (await fetch(`${baseUrl}/api/runs/${assigned.runId}`).then((r) => r.json())) as {
      run: { output: string; progress?: Array<{ text: string }>; artifacts?: Array<{ title: string }> };
    };
    assert.match(runDetail.run.output, /Completed attempt #1/);
    assert.equal(runDetail.run.progress?.length, 1);
    assert.equal(runDetail.run.artifacts?.length, 1);

    // Subtask created by member uses keel.kind === "task" and requires approval before claiming
    const allTasks = kernel.board.listItems({ zone: "tasks" });
    const subtask = allTasks.find((t) => t.title === "Follow-up edge case");
    assert.ok(subtask);
    assert.equal(subtask.payload.needsApproval, true);
    assert.equal((subtask.payload.keel as { kind?: string } | undefined)?.kind, "task");

    // Non-existent item returns 400 + ITEM_NOT_FOUND (distinct from 404 ROUTE_NOT_FOUND)
    const missingItemRes = await fetch(`${baseUrl}/api/items/item_does_not_exist`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "x" }),
    });
    assert.equal(missingItemRes.status, 400);
    const missingBody = (await missingItemRes.json()) as { code?: string };
    assert.equal(missingBody.code, "ITEM_NOT_FOUND");
    const claimBlocked = await fetch(`${baseUrl}/api/items/${subtask.id}/assign`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ agentId: "mock-worker" }),
    });
    assert.equal(claimBlocked.status, 409);

    // Approve subtask -> now needsApproval is false
    const approveSubRes = await fetch(`${baseUrl}/api/items/${subtask.id}/approve-subtask`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(approveSubRes.status, 200);

    // Review with "changes" -> wakes same worker with resumed session
    const changesRes = await fetch(`${baseUrl}/api/items/${task.id}/review`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ verdict: "changes", comment: "Please add error handling" }),
    });
    assert.equal(changesRes.status, 200);
    const changesBody = (await changesRes.json()) as { runId?: string };
    assert.ok(changesBody.runId);

    await kernel.runtime.waitIdle();
    assert.equal(attempt, 2);
    assert.deepEqual(seenSessions, [undefined, "sess_fixed_01"]);

    const staleRes = await fetch(`${baseUrl}/api/items/${task.id}/review`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ verdict: "approve", version: 1 }),
    });
    assert.equal(staleRes.status, 409);
    assert.equal(kernel.board.getItem(task.id)?.ownerState, "reviewing");

    const approveRes = await fetch(`${baseUrl}/api/items/${task.id}/review`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ verdict: "approve", comment: "LGTM" }),
    });
    assert.equal(approveRes.status, 200);
    const resolvedItem = kernel.board.getItem(task.id)!;
    assert.equal((resolvedItem.payload.lastReview as { version: number }).version, 2);
    assert.equal(resolvedItem.status, "resolved");
    assert.equal(resolvedItem.owner, null);

    // Resolved item cannot be assigned again (409)
    const reassignRes = await fetch(`${baseUrl}/api/items/${task.id}/assign`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ agentId: "mock-worker" }),
    });
    assert.equal(reassignRes.status, 409);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    kernel.close();
  }
});

test("result-block fallback, skipReview auto-resolve, and unsubmitted notification", async () => {
  const parsed = parseKeelResultBlock(
    'Done!\n```keel-result\n{"submit":"Finished via block","artifacts":[{"title":"Report","kind":"doc","body":"OK"}]}\n```',
  );
  assert.equal(parsed?.submit, "Finished via block");
  assert.equal(parsed?.artifacts?.length, 1);

  const kernel = createKernel(
    { dbPath: ":memory:" },
    {
      autoWake: false,
      mockHandler: (_agent, packet) => {
        if (packet.slice?.title === "Quick fix") {
          return 'All done.\n```keel-result\n{"submit":"Quick fix complete"}\n```';
        }
        return "I forgot to call submit or include a result block.";
      },
    },
  );
  try {
    kernel.runtime.registerAgent({
      id: "mock-coder",
      name: "Mock Coder",
      adapter: "mock",
      role: "member",
      capabilities: ["coding"],
      status: "idle",
    });

    // 1. skipReview + timeoutMs + result block -> auto resolved + owner.released + timeoutMs stored
    const quick = kernel.board.createItem({
      zone: "tasks",
      kind: "task",
      title: "Quick fix",
      summary: "Small typo",
      author: "human-owner",
    });
    kernel.runtime.assignItem(quick.id, "mock-coder", { skipReview: true, timeoutMs: 60_000 });
    await kernel.runtime.waitIdle();
    const resolvedQuick = kernel.board.getItem(quick.id)!;
    assert.equal(resolvedQuick.status, "resolved");
    assert.equal(resolvedQuick.payload.timeoutMs, 60_000);
    const eventsAfterQuick = kernel.board.listEvents(0, 200);
    assert.ok(eventsAfterQuick.some((e) => e.kind === "owner.released" && e.refId === quick.id));

    // Legacy done task migration -> active + ownerState='done' becomes resolved
    const legacy = kernel.board.createItem({
      zone: "tasks",
      kind: "task",
      title: "Legacy done task",
      summary: "Done before review loop",
      author: "human-owner",
    });
    kernel.board.claimOwner(legacy.id, "mock-coder", "editing");
    kernel.board.releaseOwner(legacy.id, "mock-coder", "done");
    const migratedCount = kernel.board.migrateLegacyDoneTasks();
    assert.equal(migratedCount, 1);
    assert.equal(kernel.board.getItem(legacy.id)?.status, "resolved");

    // 2. Unsubmitted run -> marked unsubmitted, card stays claimed, secretary opens briefing
    const forgotten = kernel.board.createItem({
      zone: "tasks",
      kind: "task",
      title: "Forgot submit",
      summary: "Should warn human",
      author: "human-owner",
    });
    const { runId } = kernel.runtime.assignItem(forgotten.id, "mock-coder");
    await kernel.runtime.waitIdle();

    const run = kernel.runtime.getRun(runId)!;
    assert.equal(run.state, "unsubmitted");
    assert.equal(run.submitted, false);
    assert.equal(kernel.board.getItem(forgotten.id)?.owner, "mock-coder");
    assert.equal(kernel.board.getItem(forgotten.id)?.status, "active");

    const briefings = kernel.secretary.listBriefings("open");
    assert.ok(briefings.some((b) => b.refItemId === forgotten.id && b.summary.includes("未调用 submit")));
  } finally {
    kernel.close();
  }
});

test("queueing, cancellation, leaf/lock rules, and localhost CORS", async () => {
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });

  const kernel = createKernel(
    { dbPath: ":memory:", port: 0 },
    {
      autoWake: false,
      mockHandler: async (_agent, _packet, options) => {
        await new Promise<void>((resolve) => {
          const onAbort = () => resolve();
          options.signal?.addEventListener("abort", onAbort, { once: true });
          firstGate.then(() => {
            options.signal?.removeEventListener("abort", onAbort);
            resolve();
          });
        });
        return '```keel-result\n{"submit":"ok"}\n```';
      },
    },
  );
  kernel.runtime.registerAgent({
    id: "slow-worker",
    name: "Slow Worker",
    adapter: "mock",
    role: "member",
    capabilities: ["coding"],
    status: "idle",
  });

  const server = createHttpServer(kernel);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // CORS allows arbitrary localhost port, rejects external origin
    const localCors = await fetch(`${baseUrl}/api/health`, {
      headers: { Origin: "http://localhost:5999" },
    });
    assert.equal(localCors.headers.get("access-control-allow-origin"), "http://localhost:5999");

    const extCors = await fetch(`${baseUrl}/api/health`, {
      headers: { Origin: "https://evil.example" },
    });
    assert.equal(extCors.headers.get("access-control-allow-origin"), null);

    // Milestone cannot be claimed
    const milestone = kernel.board.createItem({
      zone: "tasks",
      kind: "milestone",
      title: "阶段 5.2",
      summary: "Milestone",
      author: "human-owner",
    });
    assert.throws(() => kernel.board.claimOwner(milestone.id, "slow-worker"), /Milestone/);

    // Two tasks queued on same worker -> second is queued, can be cancelled
    const t1 = kernel.board.createItem({ zone: "tasks", kind: "task", title: "T1", summary: "1", author: "human-owner" });
    const t2 = kernel.board.createItem({ zone: "tasks", kind: "task", title: "T2", summary: "2", author: "human-owner" });

    const a1 = kernel.runtime.assignItem(t1.id, "slow-worker");
    const a2 = kernel.runtime.assignItem(t2.id, "slow-worker");
    assert.equal(a1.queued, false);
    assert.equal(a2.queued, true);

    const agentInfo = kernel.runtime.getAgent("slow-worker");
    assert.equal(agentInfo?.queueLength, 1);

    // Cancel queued run a2
    const cancelRes = await fetch(`${baseUrl}/api/runs/${a2.runId}/cancel`, { method: "POST" });
    assert.equal(cancelRes.status, 200);
    assert.equal(kernel.runtime.getRun(a2.runId)?.state, "cancelled");

    // Non-owner cannot release t1
    assert.throws(() => kernel.board.releaseOwner(t1.id, "other-member", "idle"), /Only current owner/);

    releaseFirst();
    await kernel.runtime.waitIdle();
  } finally {
    releaseFirst();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    kernel.close();
  }
});

test("drill regressions: env policy, keel PATH shim, usage parsing, review guard, cancel actor & sessionId", async () => {
  // 1. Env policy inherits custom provider keys and strips host session vars
  process.env.CUSTOM_PROVIDER_API_KEY = "keep-me";
  process.env.CLAUDE_CODE_SESSION_ID = "strip-host-session";
  process.env.CLAUDE_CODE_MESSAGING_PORT = "strip-host-msg";
  try {
    const env = buildSafeEnv();
    assert.equal(env.CUSTOM_PROVIDER_API_KEY, "keep-me");
    assert.equal(env.CLAUDE_CODE_SESSION_ID, undefined);
    assert.equal(env.CLAUDE_CODE_MESSAGING_PORT, undefined);
  } finally {
    delete process.env.CUSTOM_PROVIDER_API_KEY;
    delete process.env.CLAUDE_CODE_SESSION_ID;
    delete process.env.CLAUDE_CODE_MESSAGING_PORT;
  }

  // 2. Keel CLI shim dir exists
  const binDir = ensureKeelCliBinDir();
  assert.ok(binDir.includes("keel-cli-bin"));

  // 3. Usage parsing for Codex and Claude
  const codexParser = new JsonlStreamParser();
  const codexOut = parseCodexEvents(
    codexParser.push(
      Buffer.from(
        [
          '{"type":"thread.started","thread_id":"thr_1"}',
          '{"type":"item.completed","item":{"type":"agent_message","text":"ok"}}',
          '{"type":"turn.completed","usage":{"input_tokens":120,"cached_input_tokens":40,"output_tokens":35}}',
        ].join("\n") + "\n",
      ),
    ),
  );
  assert.deepEqual(codexOut.usage, {
    inputTokens: 80,
    outputTokens: 35,
    cachedInputTokens: 40,
    inputTokensIncludesCache: false,
  });

  const claudeParser = new JsonlStreamParser();
  const claudeOut = parseClaudeEvents(
    claudeParser.push(
      Buffer.from(
        [
          '{"type":"system","subtype":"init","session_id":"cl_1"}',
          '{"type":"result","subtype":"success","result":"ok","total_cost_usd":0.012,"usage":{"input_tokens":200,"output_tokens":50,"cache_read_input_tokens":80,"cache_creation_input_tokens":10}}',
        ].join("\n") + "\n",
      ),
    ),
  );
  assert.deepEqual(claudeOut.usage, {
    inputTokens: 200,
    outputTokens: 50,
    cachedInputTokens: 80,
    cacheCreationTokens: 10,
    totalCostUsd: 0.012,
    inputTokensIncludesCache: false,
  });

  // 4. Summary strips markdown links
  assert.equal(truncateSummary("See [report.md](file:///tmp/report.md) for details"), "See report.md for details");

  // 5. Review guard, cancel actor & sessionId persistence, no duplicate claim, non-empty amend changes
  let releaseCancelGate!: () => void;
  const cancelGate = new Promise<void>((resolve) => {
    releaseCancelGate = resolve;
  });

  const kernel = createKernel(
    { dbPath: ":memory:" },
    {
      autoWake: false,
      mockHandler: async (_agent, packet, options) => {
        if (packet.slice?.title === "Cancelable task") {
          options.onSessionId?.("sess_before_cancel");
          await new Promise<void>((resolve) => {
            options.signal?.addEventListener("abort", () => resolve(), { once: true });
            cancelGate.then(() => resolve());
          });
          return "cancelled";
        }
        return {
          output: 'Long preamble with [link](http://example.com)\n```keel-result\n{"submit":"Clean submit summary"}\n```',
          sessionId: "sess_done",
          usage: { inputTokens: 10, outputTokens: 5 },
        };
      },
    },
  );
  try {
    kernel.runtime.registerAgent({
      id: "reg-worker",
      name: "Reg Worker",
      adapter: "mock",
      role: "member",
      capabilities: ["coding"],
      status: "idle",
      env: { AGENT_CUSTOM_VAR: "1" },
    });

    const t1 = kernel.board.createItem({
      zone: "tasks",
      kind: "task",
      title: "Submit summary test",
      summary: "Check summary & usage",
      author: "human-owner",
    });

    // Review on idle/editing task must be rejected (not reviewing)
    assert.throws(() => kernel.board.reviewItem(t1.id, "approve"), /not awaiting review/);

    const { runId } = kernel.runtime.assignItem(t1.id, "reg-worker", { timeoutMs: 90_000 });
    await kernel.runtime.waitIdle();

    const runDetail = kernel.runtime.getRun(runId)!;
    assert.equal(runDetail.summary, "Clean submit summary");
    assert.deepEqual(runDetail.usage, { inputTokens: 10, outputTokens: 5 });

    // No duplicate owner.claimed when claiming same owner+state
    const claimEventsBefore = kernel.board.listEvents(0, 200).filter((e) => e.kind === "owner.claimed" && e.refId === t1.id).length;
    kernel.board.claimOwner(t1.id, "reg-worker", "reviewing");
    const claimEventsAfter = kernel.board.listEvents(0, 200).filter((e) => e.kind === "owner.claimed" && e.refId === t1.id).length;
    assert.equal(claimEventsAfter, claimEventsBefore);

    // item.amended carries non-empty changes.payload
    const amendEvent = kernel.board.listEvents(0, 200).find((e) => e.kind === "item.amended" && e.refId === t1.id);
    assert.ok(amendEvent);
    const changes = amendEvent.payload.changes as Record<string, unknown>;
    assert.ok(changes && Object.keys(changes).length > 0);

    // Cancel running task -> actor is human-owner and sessionId is saved
    const t2 = kernel.board.createItem({
      zone: "tasks",
      kind: "task",
      title: "Cancelable task",
      summary: "Will cancel",
      author: "human-owner",
    });
    const a2 = kernel.runtime.assignItem(t2.id, "reg-worker");
    await new Promise((r) => setTimeout(r, 20));
    kernel.runtime.cancelRun(a2.runId);
    await kernel.runtime.waitIdle();

    const cancelEvt = kernel.board.listEvents(0, 300).find((e) => e.kind === "run.cancelled" && e.refId === t2.id);
    assert.equal(cancelEvt?.actor, "human-owner");
    assert.equal(kernel.runtime.getSavedSession("reg-worker", t2.id), "sess_before_cancel");
  } finally {
    releaseCancelGate();
    kernel.close();
  }
});

test("Runtime regressions: finalizing cancel guard, extended host env strip, Claude cost delta, cancelled usage, artifact dedup & kind inference", async () => {
  // 1. Extended host session env vars stripped
  const hostVars = {
    CLAUDE_CODE_HOST_TOKEN: "x",
    CLAUDE_CODE_CHILD_SESSION: "1",
    CLAUDE_CODE_SIMPLE: "1",
    CLAUDE_CODE_SDK_HAS_HOST_AUTH_REFRESH: "1",
    CLAUDE_AGENT_SDK_VERSION: "1.0",
    CLAUDE_PID: "12345",
  };
  for (const [k, v] of Object.entries(hostVars)) {
    process.env[k] = v;
  }
  try {
    const safeEnv = buildSafeEnv();
    for (const k of Object.keys(hostVars)) {
      assert.equal(safeEnv[k], undefined, `${k} should be stripped`);
    }
  } finally {
    for (const k of Object.keys(hostVars)) {
      delete process.env[k];
    }
  }

  // 2. Finalizing cancel rejected + cancelled usage preserved + unified error + artifact dedup + Claude incremental cost
  let releaseFinalizing!: () => void;
  const finalizingGate = new Promise<void>((resolve) => {
    releaseFinalizing = resolve;
  });
  let releaseUsageCancel!: () => void;
  const usageCancelGate = new Promise<void>((resolve) => {
    releaseUsageCancel = resolve;
  });

  const kernel = createKernel(
    { dbPath: ":memory:" },
    {
      autoWake: false,
      mockHandler: async (_agent, packet, options) => {
        if (packet.slice?.title === "Finalizing task") {
          // Simulate member calling keel submit while process is still wrapping up
          kernel.board.submitItem(packet.slice.id, "p3b-worker", "Submitted cleanly", { runId: packet.runId });
          kernel.runtime.markRunSubmitted(packet.runId!, "Submitted cleanly");
          await finalizingGate;
          return { output: "wrapped up", sessionId: "sess_fin" };
        }
        if (packet.slice?.title === "Cancel with usage") {
          options.onSessionId?.("sess_usage_cancel");
          options.onUsage?.({ inputTokens: 42, outputTokens: 11, inputTokensIncludesCache: false });
          await new Promise<void>((resolve) => {
            options.signal?.addEventListener("abort", () => resolve(), { once: true });
            usageCancelGate.then(() => resolve());
          });
          throw new Error("Simulated adapter raw cancel text");
        }
        return "ok";
      },
    },
  );

  // Register a custom claude-cli adapter stub to verify session-cumulative totalCostUsd diffing
  let claudeTurn = 0;
  kernel.runtime.registerAdapter({
    kind: "claude-cli",
    async invoke(_agent, _packet, options) {
      claudeTurn += 1;
      const cumulative = claudeTurn === 1 ? 0.12 : 0.17;
      options.onSessionId?.("claude_sess_cost_1");
      return {
        output: `turn ${claudeTurn}\n\`\`\`keel-result\n{"submit":"done turn ${claudeTurn}"}\n\`\`\``,
        sessionId: "claude_sess_cost_1",
        usage: {
          inputTokens: 100,
          outputTokens: 20,
          totalCostUsd: cumulative,
          inputTokensIncludesCache: false,
        },
      };
    },
  });

  try {
    kernel.runtime.registerAgent({
      id: "p3b-worker",
      name: "Runtime Worker",
      adapter: "mock",
      role: "member",
      capabilities: ["coding"],
      status: "idle",
    });
    kernel.runtime.registerAgent({
      id: "claude-cost-worker",
      name: "Claude Cost Worker",
      adapter: "claude-cli",
      role: "member",
      capabilities: ["coding"],
      status: "idle",
    });

    // A. Finalizing cancel guard
    const tFin = kernel.board.createItem({
      zone: "tasks",
      kind: "task",
      title: "Finalizing task",
      summary: "Submit then wrap up",
      author: "human-owner",
    });
    const aFin = kernel.runtime.assignItem(tFin.id, "p3b-worker");
    await new Promise((r) => setTimeout(r, 25));
    assert.throws(
      () => kernel.runtime.cancelRun(aFin.runId),
      (err: unknown) => err instanceof Error && /already submitted/i.test(err.message),
    );
    assert.equal(kernel.board.getItem(tFin.id)?.ownerState, "reviewing");
    releaseFinalizing();
    await kernel.runtime.waitIdle();
    assert.equal(kernel.board.getItem(tFin.id)?.ownerState, "reviewing");

    // B. Cancelled run keeps usage & normalizes error text
    const tCancel = kernel.board.createItem({
      zone: "tasks",
      kind: "task",
      title: "Cancel with usage",
      summary: "Should keep usage on cancel",
      author: "human-owner",
    });
    const aCancel = kernel.runtime.assignItem(tCancel.id, "p3b-worker");
    await new Promise((r) => setTimeout(r, 25));
    kernel.runtime.cancelRun(aCancel.runId);
    await kernel.runtime.waitIdle();
    const cancelledRun = kernel.runtime.getRun(aCancel.runId)!;
    assert.equal(cancelledRun.state, "cancelled");
    assert.equal(cancelledRun.error, "Cancelled by user");
    assert.deepEqual(cancelledRun.usage, { inputTokens: 42, outputTokens: 11, inputTokensIncludesCache: false });

    // C. Artifact dedup on same path + kind inference when kind omitted
    const art1 = kernel.board.addArtifact({
      itemId: tFin.id,
      actor: "p3b-worker",
      title: "notes/report.md",
      path: "./notes/report.md",
      body: "v1",
      runId: "run_v1",
    });
    assert.equal(art1.artifact.kind, "doc");
    const art2 = kernel.board.addArtifact({
      itemId: tFin.id,
      actor: "p3b-worker",
      title: "notes/report.md",
      path: "notes\\report.md",
      body: "v2",
      runId: "run_v2",
    });
    assert.equal(art2.artifact.id, art1.artifact.id);
    assert.equal(art2.artifact.summary, "v2");
    assert.equal(kernel.board.getArtifactsForItem(tFin.id).length, 1);

    // D. Claude session-cumulative totalCostUsd -> incremental per-run cost
    const tCost = kernel.board.createItem({
      zone: "tasks",
      kind: "task",
      title: "Claude cost delta",
      summary: "Two turns on same session",
      author: "human-owner",
    });
    const turn1 = kernel.runtime.assignItem(tCost.id, "claude-cost-worker");
    await kernel.runtime.waitIdle();
    assert.equal(kernel.runtime.getRun(turn1.runId)?.usage?.totalCostUsd, 0.12);

    kernel.board.reviewItem(tCost.id, "changes", "Please refine");
    const turn2 = kernel.runtime.assignItem(tCost.id, "claude-cost-worker");
    await kernel.runtime.waitIdle();
    assert.equal(kernel.runtime.getRun(turn2.runId)?.usage?.totalCostUsd, 0.05);
  } finally {
    releaseFinalizing();
    releaseUsageCancel();
    kernel.close();
  }
});
