import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createKernel } from "../src/kernel.ts";

function setup(t: TestContext) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let releaseEarlier!: () => void;
  const earlierGate = new Promise<void>((resolve) => { releaseEarlier = resolve; });
  const kernel = createKernel({ dbPath: ":memory:" }, {
    autoWake: false,
    mockHandler: async (_agent, packet, options) => {
      if (packet.prompt === "slow") await gate;
      if (packet.prompt === "earlier") await earlierGate;
      return { output: "done", sessionId: options.resumeSessionId };
    },
  });
  t.after(() => kernel.close());
  kernel.worktree.updateConfig({ enabled: false });
  for (const id of ["first", "second"]) {
    kernel.runtime.registerAgent({ id, name: id, adapter: "mock", role: "member", capabilities: [], status: "idle" });
  }
  const finished = (runId: string) => kernel.board.listEvents(0, 500)
    .filter((e) => e.kind === "run.finished" && e.payload.runId === runId);
  return { kernel, release, releaseEarlier, finished };
}

test("a run that finds its session busy closes its record and reports the failure", async (t) => {
  const { kernel, release, releaseEarlier, finished } = setup(t);
  const item = kernel.board.createItem({ zone: "tasks", kind: "task", title: "Shared", summary: "", author: "human-owner" });
  // The second member's run waits in its queue while the session is still free, then the first takes it.
  const earlier = kernel.runtime.enqueueRun("second", "earlier");
  const blocked = kernel.runtime.enqueueRun("second", "quick", { resumeSessionId: "shared-session", sliceId: item.id });
  const holder = kernel.runtime.enqueueRun("first", "slow", { resumeSessionId: "shared-session", sliceId: item.id });
  releaseEarlier();
  await earlier.done;

  const result = await blocked.done;
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /already has an active run/);
  assert.equal(kernel.runtime.getRun(blocked.runId)?.state, "failed");
  const events = finished(blocked.runId);
  assert.equal(events.length, 1);
  assert.equal(events[0]?.refId, item.id);
  assert.equal(events[0]?.payload.state, "failed");
  assert.equal(events[0]?.payload.purpose, "task");
  assert.equal(events[0]?.payload.notStarted, true);

  release();
  assert.equal((await holder.done).ok, true);
});

test("a queued run whose member was removed closes its record and reports the failure", async (t) => {
  const { kernel, release, finished } = setup(t);
  const busy = kernel.runtime.enqueueRun("first", "slow");
  const waiting = kernel.runtime.enqueueRun("first", "quick");
  kernel.db.prepare("DELETE FROM agents WHERE id = 'first'").run();
  release();
  await busy.done;

  const result = await waiting.done;
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /Agent not registered/);
  assert.equal(kernel.runtime.getRun(waiting.runId)?.state, "failed");
  assert.equal(finished(waiting.runId).length, 1);
});
