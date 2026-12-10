import assert from "node:assert/strict";
import test from "node:test";
import type { AddressInfo } from "node:net";
import { createKernel } from "../src/kernel.ts";
import { createHttpServer } from "../src/api/server.ts";
import { parseKeelResultBlock } from "../src/services/result-block.ts";

test("P1 core loop: assign -> token writeback -> review changes (session resume) -> approve resolved", async () => {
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

    // Review with "approve" -> status becomes resolved and owner is released
    const approveRes = await fetch(`${baseUrl}/api/items/${task.id}/review`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ verdict: "approve", comment: "LGTM" }),
    });
    assert.equal(approveRes.status, 200);
    const resolvedItem = kernel.board.getItem(task.id)!;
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
      title: "M5.2",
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
