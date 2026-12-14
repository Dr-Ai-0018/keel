import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { AddressInfo } from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createKernel } from "../src/kernel.ts";
import { createHttpServer } from "../src/api/server.ts";
import { KernelError } from "../src/infrastructure/errors.ts";
import { RunOutputBuffer } from "../src/services/run-output.ts";
import { PiCliAdapter } from "../src/adapters/extra-harnesses.ts";

function setup(t: TestContext) {
  const kernel = createKernel({ dbPath: ":memory:" }, { autoWake: false });
  t.after(() => kernel.close());
  kernel.worktree.updateConfig({ enabled: false });
  kernel.db.exec("DELETE FROM agents");
  for (const id of ["author", "reviewer"]) {
    kernel.runtime.registerAgent({ id, name: id, role: "member", adapter: "mock", capabilities: [], status: "idle" });
  }
  const item = kernel.board.createItem({
    zone: "tasks", kind: "task", title: "检查输入", summary: "", author: "human-owner",
    payload: { autonomy: { selfClaim: true, review: "human" } },
  });
  return { kernel, item };
}

test("failed assignment restores ownership through an activity record", (t) => {
  const { kernel, item } = setup(t);
  kernel.runtime.enqueueRun = () => { throw new Error("queue unavailable"); };
  assert.throws(() => kernel.runtime.assignItem(item.id, "author"), /queue unavailable/);
  assert.equal(kernel.board.getItem(item.id)?.owner, null);
  const released = kernel.board.latestItemEvent(item.id, "owner.released");
  assert.equal(released?.payload.previousOwner, "author");
  assert.equal(released?.payload.nextState, "idle");
});

test("failed reassignment restores the same owner's previous state", (t) => {
  const { kernel, item } = setup(t);
  kernel.board.claimOwner(item.id, "author", "waiting");
  kernel.runtime.enqueueRun = () => { throw new Error("queue unavailable"); };
  assert.throws(() => kernel.runtime.assignItem(item.id, "author"), /queue unavailable/);
  assert.equal(kernel.board.getItem(item.id)?.ownerState, "waiting");
  const restored = kernel.board.latestItemEvent(item.id, "owner.claimed");
  assert.equal(restored?.payload.state, "waiting");
  assert.equal(restored?.payload.reason, "assignment-failed");
});

test("cancel restores an owned card even after the member creates a subtask", async (t) => {
  const { kernel, item } = setup(t);
  kernel.board.claimOwner(item.id, "author", "waiting");
  let started!: () => void;
  const ready = new Promise<void>((resolve) => { started = resolve; });
  kernel.runtime.registerAdapter({ kind: "mock", invoke: async (_a, _p, options) => {
    started();
    await new Promise<void>((resolve) => options.signal?.addEventListener("abort", () => resolve(), { once: true }));
    throw new Error("cancelled");
  } });
  const run = kernel.runtime.enqueueRun("author", "wait", { sliceId: item.id });
  await ready;
  kernel.board.createSubtask(item.id, "author", "检查边界");
  const before = kernel.board.latestItemEvent(item.id, "owner.claimed")!.seq;
  kernel.runtime.cancelRun(run.runId);
  await run.done;
  assert.equal(kernel.board.getItem(item.id)?.ownerState, "editing");
  const claimed = kernel.board.latestItemEvent(item.id, "owner.claimed")!;
  assert.ok(claimed.seq > before);
  assert.equal(claimed.payload.state, "editing");
});

test("ownership changes roll back when the activity write fails", (t) => {
  const { kernel, item } = setup(t);
  kernel.db.exec(`CREATE TRIGGER fail_owner BEFORE INSERT ON ledger_events
    WHEN NEW.kind IN ('owner.claimed', 'owner.released') BEGIN SELECT RAISE(ABORT, 'write failed'); END`);
  assert.throws(() => kernel.board.claimOwner(item.id, "author"), /write failed/);
  assert.equal(kernel.board.getItem(item.id)?.owner, null);
  assert.throws(() => kernel.board.releaseOwner(item.id, "author", "done"), /write failed/);
  assert.equal(kernel.board.getItem(item.id)?.ownerState, "idle");
});

test("conflict resolution records each handled briefing once", (t) => {
  const { kernel, item } = setup(t);
  const div = kernel.board.openDivergence("author", "合并冲突", "选择处理方式", [
    { id: "a", label: "重试", rationale: "", proposedBy: "author" },
    { id: "b", label: "等待", rationale: "", proposedBy: "reviewer" },
  ], { reason: "worktree_merge_conflict", refItemId: item.id });
  const service = kernel.autonomy.conflicts;
  const briefings = kernel.secretary.listBriefings().filter((b) => b.refItemId === div.id);
  assert.ok(briefings.length > 0);
  service.resolveMergeConflictsOnMerged(item.id);
  service.resolveMergeConflictsOnMerged(item.id);
  const handled = kernel.board.listEvents(0, 1000).filter((e) => e.kind === "briefing.handled" && e.refId === div.id);
  assert.deepEqual(handled.map((e) => e.payload.briefingId).sort(), briefings.map((b) => b.id).sort());
});

test("conflict owner lookup finds the newest claim beyond a hundred events", (t) => {
  const { kernel, item } = setup(t);
  for (let i = 0; i < 110; i++) kernel.board.appendEvent("human-owner", "highlight.flagged", { note: "history" }, item.id);
  kernel.board.claimOwner(item.id, "author");
  kernel.board.releaseOwner(item.id, "author", "idle");
  const service = kernel.autonomy.conflicts;
  assert.equal(service.findLatestOwnerForConflict(kernel.board.getItem(item.id)!), "author");
});

test("repeated self claim preserves state without queueing another run", (t) => {
  const { kernel, item } = setup(t);
  kernel.board.claimOwner(item.id, "author", "reviewing");
  let queued = 0;
  kernel.runtime.enqueueRun = () => { queued++; throw new Error("must not enqueue"); };
  const result = kernel.autonomy.claimItemForAgent(item.id, "author");
  assert.equal(result.item.ownerState, "reviewing");
  assert.equal(result.runId, undefined);
  assert.equal(queued, 0);
});

test("HTTP repeated claim from an offer succeeds without starting work again", async (t) => {
  const { kernel, item } = setup(t);
  const server = createHttpServer(kernel);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  kernel.runtime.registerAdapter({ kind: "mock", invoke: async (_a, _p, options) => {
    const claim = (autoStart: boolean) => fetch(`${url}/api/items/${item.id}/claim`, {
      method: "POST", headers: { Authorization: `Bearer ${options.envOverrides!.KEEL_RUN_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ autoStart }),
    });
    assert.equal((await claim(false)).status, 200);
    const repeated = await claim(true);
    assert.equal(repeated.status, 200);
    assert.equal((await repeated.json() as { runId?: string }).runId, undefined);
    return { output: "claimed" };
  } });
  const result = await kernel.runtime.invokeAgent("author", "offer", { purpose: "swarm_offer" });
  assert.equal(result.ok, true, result.error);
  assert.equal(kernel.runtime.listRuns().length, 1);
  assert.equal(kernel.board.listEvents(0, 1000).filter((e) => e.kind === "owner.claimed").length, 1);
});

test("manual claim can still change the current owner's state", async (t) => {
  const { kernel, item } = setup(t);
  kernel.board.claimOwner(item.id, "author", "editing");
  const server = createHttpServer(kernel);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const response = await fetch(`${url}/api/items/${item.id}/claim`, {
    method: "POST", body: JSON.stringify({ agentId: "author", state: "waiting" }),
  });
  assert.equal(response.status, 200);
  assert.equal(kernel.board.getItem(item.id)?.ownerState, "waiting");
  assert.equal(kernel.runtime.listRuns().length, 0);
});

test("output buffering preserves kind order and flushes by size and time", async (t) => {
  const { kernel, item } = setup(t);
  const buffer = new RunOutputBuffer(kernel.board, "author", "stream", item.id, 5, 4);
  buffer.push({ kind: "text", text: "ab" });
  buffer.push({ kind: "tool", text: "cd" });
  buffer.push({ kind: "tool", text: "ef" });
  assert.deepEqual(kernel.board.listEvents(0, 1000).filter((e) => e.kind === "run.output").map((e) => e.payload.text), ["ab", "cdef"]);
  buffer.push({ kind: "text", text: "g" });
  await new Promise((resolve) => setTimeout(resolve, 20));
  buffer.flush();
  assert.deepEqual(kernel.board.listEvents(0, 1000).filter((e) => e.kind === "run.output").map((e) => [e.payload.streamKind, e.payload.text]),
    [["text", "ab"], ["tool", "cdef"], ["text", "g"]]);
});

test("pi adapter only forwards frames containing text", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "keel-pi-output-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const command = path.join(dir, "fake-pi.cjs");
  const frames = [
    { type: "session", id: "session" },
    { type: "message_update", delta: "" },
    { type: "message_update", delta: "hello" },
    { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "hello" }] } },
    { type: "agent_end" },
  ];
  fs.writeFileSync(command, `process.stdout.write(${JSON.stringify(frames.map((f) => JSON.stringify(f)).join("\n") + "\n")});`);
  const texts: Array<string | undefined> = [];
  const result = await new PiCliAdapter().invoke({
    id: "author", name: "author", role: "member", adapter: "pi-cli", capabilities: [], status: "idle", command,
  }, { intent: null, slice: null, inbox: [], relatedDivergences: [], prompt: "test", agentId: "author" }, {
    cwd: dir, timeoutMs: 5000, onStreamEvent: (e) => texts.push(e.text),
  });
  assert.equal(result.output, "hello");
  assert.deepEqual(texts, ["hello", "hello"]);
});

for (const outcome of ["success", "failure", "cancel"] as const) {
  test(`stream output batches text and skips empty events on ${outcome}`, async (t) => {
    const { kernel, item } = setup(t);
    kernel.runtime.registerAdapter({ kind: "mock", invoke: async (_agent, packet, options) => {
      options.onStreamEvent?.({ kind: "pi.event" });
      options.onStreamEvent?.({ kind: "pi.event", text: "" });
      for (const text of ["hello", " ", "world"]) options.onStreamEvent?.({ kind: "pi.event", text });
      if (outcome === "cancel") {
        kernel.runtime.cancelRun(packet.runId!);
        options.onStreamEvent?.({ kind: "pi.event", text: "too late" });
      }
      if (outcome !== "success") throw new Error("stopped");
      return { output: "hello world" };
    } });
    await kernel.runtime.invokeAgent("author", "stream", { sliceId: item.id });
    const output = kernel.board.listEvents(0, 1000).filter((e) => e.kind === "run.output");
    assert.deepEqual(output.map((e) => e.payload.text), ["hello world"]);
    const finished = kernel.board.latestItemEvent(item.id, "run.finished");
    assert.ok(!finished || output[0]!.seq < finished.seq);
    if (outcome === "cancel") {
      assert.ok(output[0]!.seq < kernel.board.latestItemEvent(item.id, "run.cancelled")!.seq);
    }
  });
}

test("HTTP distinguishes unexpected failures from domain and input errors", async (t) => {
  const { kernel } = setup(t);
  const server = createHttpServer(kernel);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  kernel.board.listItems = () => { throw new Error("storage failed"); };
  assert.equal((await fetch(`${url}/api/board`)).status, 500);
  kernel.board.listItems = () => { throw new KernelError("unavailable", 409, "BUSY"); };
  const domain = await fetch(`${url}/api/board`);
  assert.equal(domain.status, 409);
  assert.equal((await domain.json() as { code: string }).code, "BUSY");
  assert.equal((await fetch(`${url}/api/board/items`, { method: "POST", body: "{" })).status, 400);
});

test("invalid highlights and divergences use domain errors", (t) => {
  const { kernel } = setup(t);
  assert.throws(() => kernel.board.flagHighlight("missing", "author", "check"),
    (err: unknown) => err instanceof KernelError && err.code === "ITEM_NOT_FOUND");
  assert.throws(() => kernel.board.openDivergence("author", "冲突", "", []),
    (err: unknown) => err instanceof KernelError && err.statusCode === 400);
});

test("invalid briefing acknowledgements remain client errors", async (t) => {
  const { kernel } = setup(t);
  const divergence = kernel.board.openDivergence("author", "选择方案", "", [
    { id: "a", label: "重试", rationale: "", proposedBy: "author" },
    { id: "b", label: "等待", rationale: "", proposedBy: "reviewer" },
  ]);
  const briefing = kernel.secretary.listBriefings().find((entry) => entry.refItemId === divergence.id)!;
  const server = createHttpServer(kernel);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  for (const id of ["missing", briefing.id]) {
    const response = await fetch(`${url}/api/briefings/${id}/ack`, { method: "POST", body: "{}" });
    assert.equal(response.status, 400);
  }
});

test("a failed activity write leaves a briefing open", (t) => {
  const { kernel, item } = setup(t);
  kernel.board.flagHighlight(item.id, "author", "检查结果");
  const briefing = kernel.secretary.listBriefings().find((entry) => entry.refItemId === item.id)!;
  kernel.db.exec(`CREATE TRIGGER fail_handled BEFORE INSERT ON ledger_events
    WHEN NEW.kind = 'briefing.handled' BEGIN SELECT RAISE(ABORT, 'write failed'); END`);
  assert.throws(() => kernel.secretary.acknowledgeBriefing(briefing.id), /write failed/);
  assert.ok(kernel.secretary.listBriefings("open").some((entry) => entry.id === briefing.id));
});

test("default reviews use availability and require explicit self-check configuration", (t) => {
  const { kernel } = setup(t);
  assert.deepEqual(kernel.autonomy.getConfig().selfCheckAdapters, []);
  kernel.runtime.registerAgent({ id: "author", name: "author", role: "member", adapter: "codex-cli", capabilities: [], status: "idle" });
  kernel.runtime.registerAgent({ id: "local", name: "local", role: "member", adapter: "pi-cli", capabilities: [], status: "running" });
  const service = kernel.autonomy.reviews;
  assert.equal(service.pickPeerReviewer("author")?.id, "reviewer");
  kernel.autonomy.updateConfig({ reviewerCostRank: ["local", "reviewer"], selfCheckAdapters: ["mock"] });
  assert.equal(service.pickPeerReviewer("author")?.id, "reviewer");
  kernel.db.exec("UPDATE agents SET status = 'idle' WHERE id = 'local'");
  assert.equal(service.pickPeerReviewer("author")?.id, "local");
  assert.deepEqual(kernel.autonomy.getConfig().selfCheckAdapters, ["mock"]);
});

test("allocation profiles describe the actual run and rejection windows", async (t) => {
  const { kernel, item } = setup(t);
  let prompt = "";
  kernel.runtime.invokeDirectForSecretary = async (_agent, text) => {
    prompt = text;
    return '{"assignments":[]}';
  };
  const service = kernel.autonomy.claims as unknown as {
    allocateWithSecretary(...args: unknown[]): Promise<unknown>;
  };
  await service.allocateWithSecretary(kernel.runtime.getAgent("author"), [item], [],
    [kernel.runtime.getAgent("reviewer")], new Map([["reviewer", 1]]));
  const line = prompt.split("\n").find((text) => text.startsWith("Members: "))!;
  const members = JSON.parse(line.slice("Members: ".length));
  assert.ok(members[0].runHistory);
  assert.equal(members[0].thisRound, undefined);
  assert.match(prompt, /latest 30 task runs/);
  assert.match(prompt, /rejections counts all recorded change requests/);
});

test("only agents registered as secretaries may release or submit someone else's card", (t) => {
  const { kernel, item } = setup(t);
  kernel.runtime.registerAgent({ id: "helper-secretary", name: "helper", role: "member", adapter: "mock", capabilities: [], status: "idle" });
  kernel.runtime.registerAgent({ id: "notes", name: "notes", role: "secretary", adapter: "mock", capabilities: [], status: "idle" });
  kernel.board.claimOwner(item.id, "author");
  assert.throws(() => kernel.board.releaseOwner(item.id, "helper-secretary"), { statusCode: 403 });
  assert.throws(() => kernel.board.submitItem(item.id, "helper-secretary", "draft"), { statusCode: 403 });
  assert.equal(kernel.board.getItem(item.id)?.owner, "author");
  assert.equal(kernel.board.releaseOwner(item.id, "notes", "idle").owner, null);
});
test("a submission is announced only after the card, run and automatic approval are all saved", async (t) => {
  const kernel = createKernel({ dbPath: ":memory:" }, { autoWake: false, mockHandler: () => '```keel-result\n{"submit":"ready"}\n```' });
  t.after(() => kernel.close());
  kernel.worktree.updateConfig({ enabled: false });
  kernel.db.exec("DELETE FROM agents");
  kernel.runtime.registerAgent({ id: "author", name: "author", role: "member", adapter: "mock", capabilities: [], status: "idle" });
  const seen: Array<{ runSubmitted: unknown; status?: string; approved: boolean }> = [];
  kernel.bus.subscribe("item.submitted", (event) => {
    const runId = String(event.payload.runId);
    seen.push({
      runSubmitted: kernel.db.prepare("SELECT submitted FROM runs WHERE id = ?").get(runId)?.submitted,
      status: kernel.board.getItem(event.refId!)?.status,
      approved: Boolean(kernel.board.latestItemEvent(event.refId!, "item.reviewed")),
    });
  });
  const item = kernel.board.createItem({
    zone: "tasks", kind: "task", title: "Quick fix", summary: "", author: "human-owner", payload: { autonomy: { review: "none" } },
  });
  kernel.runtime.assignItem(item.id, "author");
  await kernel.runtime.waitIdle();
  assert.deepEqual(seen, [{ runSubmitted: 1, status: "resolved", approved: true }]);

  const failing = kernel.board.createItem({ zone: "tasks", kind: "task", title: "Second fix", summary: "", author: "human-owner" });
  t.mock.method(kernel.runtime, "markRunSubmitted", () => { throw new Error("disk full"); });
  kernel.runtime.assignItem(failing.id, "author");
  await kernel.runtime.waitIdle();
  assert.equal(kernel.board.latestItemEvent(failing.id, "item.submitted"), null);
  assert.equal(kernel.board.getItem(failing.id)?.payload.lastSubmission, undefined);
  assert.equal(seen.length, 1);
});