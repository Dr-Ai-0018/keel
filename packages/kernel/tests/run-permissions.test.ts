import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import { createKernel } from "../src/kernel.ts";
import { createHttpServer } from "../src/api/server.ts";

type Send = (route: string, body: object, method?: string) => Promise<number>;

async function setup(t: TestContext, act: (prompt: string, send: Send, item: string) => Promise<string>) {
  const kernel = createKernel({ dbPath: ":memory:" }, {
    autoWake: false,
    mockHandler: async (_, packet, options) => {
      const send: Send = async (route, body, method = "POST") => {
        const path = route.startsWith("/") ? route : `/api/runs/${packet.runId}/${route}`;
        const res = await fetch(baseUrl + path, {
          method,
          headers: { Authorization: `Bearer ${options.envOverrides?.KEEL_RUN_TOKEN}`, "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        await res.text();
        return res.status;
      };
      return act(packet.prompt, send, packet.slice!.id);
    },
  });
  kernel.worktree.updateConfig({ enabled: false });
  kernel.db.exec("DELETE FROM agents");
  for (const id of ["author", "reviewer", "secretary"]) {
    kernel.runtime.registerAgent({ id, name: id, role: id === "secretary" ? "secretary" : "member", adapter: "mock", status: "idle", capabilities: [] });
  }
  const server = createHttpServer(kernel);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    kernel.close();
  });
  const item = kernel.board.createItem({
    zone: "tasks", kind: "task", title: "Check input", summary: "", author: "human-owner",
    payload: { autonomy: { review: "peer", selfClaim: false } },
  });
  return { kernel, item };
}

test("self-check cannot submit through HTTP or a result block before peer review", async (t) => {
  const responses: number[] = [];
  const { kernel, item } = await setup(t, async (prompt, send) => {
    if (prompt.includes("fresh eyes")) {
      responses.push(await send("submit", { summary: "bypass" }));
      return '```keel-result\n{"submit":"second attempt"}\n```';
    }
    if (prompt.includes("You are reviewing")) {
      responses.push(await send("review", { verdict: "approve", comment: "ok" }));
      return "approved";
    }
    return '```keel-result\n{"submit":"ready"}\n```';
  });
  kernel.autonomy.updateConfig({ enabled: true, selfCheckAdapters: ["mock"], reviewSpotCheckRate: 0 });
  kernel.runtime.assignItem(item.id, "author");
  await kernel.runtime.waitIdle();
  assert.deepEqual(responses, [403, 200]);
  const check = kernel.runtime.listRuns({ itemId: item.id }).find((r) => r.purpose === "self_check");
  assert.ok(check && !check.submitted);
  assert.equal(kernel.db.prepare("SELECT skip_review FROM runs WHERE id = ?").get(check.runId)?.skip_review, 0);
  assert.equal(kernel.board.listEvents().filter((e) => e.kind === "item.submitted").length, 1);
  assert.equal(kernel.board.getItem(item.id)?.status, "resolved");
});

test("members can edit task notes but only a secretary or human can change review settings", async (t) => {
  const statuses: number[] = [];
  const fields = ["autonomy", "skipReview", "acceptanceCommand", "allowedPaths", "scopeBase", "rejectionCount", "selfCheck", "spotCheck",
    "failedReviewers", "reviewStalled", "lastSubmission", "lastReview", "activeConflictRunId", "needsApproval"];
  const { kernel, item } = await setup(t, async (prompt, send, id) => {
    if (prompt === "member") {
      for (const field of fields) {
        statuses.push(await send(`/api/items/${id}`, {
          actor: "secretary", title: "unauthorized", payload: { [field]: field === "autonomy" ? { review: "none" } : null },
        }, "PATCH"));
      }
      statuses.push(await send(`/api/board/items/${id}`, { payload: { note: "draft" } }, "PATCH"));
    } else {
      statuses.push(await send(`/api/items/${id}`, { payload: { acceptanceCommand: "check" } }, "PATCH"));
    }
    return "done";
  });
  kernel.board.claimOwner(item.id, "author", "editing");
  await kernel.runtime.invokeAgent("author", "member", { sliceId: item.id });
  await kernel.runtime.invokeAgent("secretary", "secretary", { sliceId: item.id });
  assert.deepEqual(statuses, [...fields.map(() => 403), 200, 200]);
  const updated = kernel.board.getItem(item.id)!;
  assert.equal(updated.title, item.title);
  assert.deepEqual(updated.payload, { ...item.payload, note: "draft", acceptanceCommand: "check" });
});

test("a late review and an earlier dispute cannot approve a resubmission", async (context) => {
  const responses: number[] = [];
  const { kernel, item } = await setup(context, async (_, send) => {
    kernel.board.reviewItem(item.id, "changes", "Revise");
    kernel.board.submitItem(item.id, "author", "Second");
    responses.push(await send("review", { verdict: "approve" }));
    return "done";
  });
  kernel.board.submitItem(item.id, "author", "First");
  const dispute = (await kernel.autonomy.submitPeerReview(item.id, "peer", "escalate", "Check")).divergence!;
  await kernel.runtime.invokeAgent("reviewer", "review", { sliceId: item.id, purpose: "review", reviewItemId: item.id });
  assert.deepEqual(responses, [409]);
  await assert.rejects(async () => kernel.secretary.applySovereignDecision({ divergenceId: dispute.id, action: "adopt", chosenOptionId: "opt-accept", note: "OK" }), /版本/);
  assert.equal(kernel.board.getItem(item.id)?.ownerState, "reviewing");
  const events = kernel.board.listEvents();
  assert.deepEqual(events.filter(event => event.kind === "item.submitted").map(event => event.payload.version), [1, 2]);
  assert.equal(events.filter(event => event.kind === "review.stale").length, 2);
});

test("review tokens allow progress and review but cannot block or change a task", async (t) => {
  const statuses: number[] = [];
  const { kernel, item } = await setup(t, async (_, send, id) => {
    statuses.push(await send("block", { reason: "stop" }));
    statuses.push(await send("artifacts", { title: "extra" }));
    statuses.push(await send("subtasks", { title: "extra" }));
    statuses.push(await send("submit", { summary: "extra" }));
    statuses.push(await send(`/api/items/${id}`, { summary: "extra" }, "PATCH"));
    statuses.push(await send("progress", { text: "checking" }));
    statuses.push(await send("review", { verdict: "approve", comment: "ok" }));
    return '```keel-result\n{"block":"stop"}\n```';
  });
  kernel.board.claimOwner(item.id, "author", "editing");
  kernel.board.submitItem(item.id, "author", "ready");
  await kernel.runtime.invokeAgent("reviewer", "review", { sliceId: item.id, purpose: "review", reviewItemId: item.id });
  assert.deepEqual(statuses, [403, 403, 403, 403, 403, 200, 200]);
  assert.equal(kernel.board.getItem(item.id)?.ownerState, "done");
  assert.ok(!kernel.board.listEvents().some((e) => e.kind === "task.blocked"));
});

test("a run token can look up its own runs and another member's run", async (t) => {
  const statuses: number[] = [];
  let baseUrl = "";
  let otherRunId = "";
  const kernel = createKernel({ dbPath: ":memory:" }, {
    autoWake: false,
    mockHandler: async (agent, packet, options) => {
      if (agent.id !== "author") return "done";
      for (const runId of [packet.runId, otherRunId]) {
        const res = await fetch(`${baseUrl}/api/runs/${runId}`, { headers: { Authorization: `Bearer ${options.envOverrides?.KEEL_RUN_TOKEN}` } });
        await res.text();
        statuses.push(res.status);
      }
      return "done";
    },
  });
  kernel.worktree.updateConfig({ enabled: false });
  kernel.db.exec("DELETE FROM agents");
  for (const id of ["author", "reviewer"]) {
    kernel.runtime.registerAgent({ id, name: id, role: "member", adapter: "mock", status: "idle", capabilities: [] });
  }
  const server = createHttpServer(kernel);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    kernel.close();
  });
  otherRunId = kernel.runtime.enqueueRun("reviewer", "private notes").runId;
  await kernel.runtime.waitIdle();
  await kernel.runtime.invokeAgent("author", "look around");
  assert.deepEqual(statuses, [200, 200]);
  assert.equal((await fetch(`${baseUrl}/api/runs/${otherRunId}`)).status, 200);
});