import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { AgentDescriptor } from "@keel/shared";
import { createKernel } from "../src/kernel.ts";

function setup(context: TestContext, options: Parameters<typeof createKernel>[1] = {}) {
  const kernel = createKernel({ dbPath: ":memory:" }, { autoWake: false, ...options });
  context.after(async () => {
    kernel.autonomy.dispose();
    await kernel.runtime.waitIdle();
    kernel.close();
  });
  kernel.db.exec("DELETE FROM agents WHERE role = 'member'");
  const member = (id: string, costTier?: AgentDescriptor["costTier"]) => kernel.runtime.registerAgent({
    id, name: id, costTier, role: "member", adapter: "mock", status: "idle", capabilities: [],
  });
  const task = (payload: Record<string, unknown> = {}) => kernel.board.createItem({
    zone: "tasks", kind: "task", title: "Test task", summary: "Make a change", author: "human-owner", payload,
  });
  return { kernel, member, task };
}

test("reviews prefer lower cost tiers unless the project specifies a reviewer order", (context) => {
  const { kernel, member } = setup(context);
  member("author");
  member("expensive", 3);
  member("local", 0);
  assert.equal(kernel.runtime.getAgent("author")?.costTier, 2);
  const pick = () => kernel.autonomy.reviews.pickPeerReviewer("author")?.id;
  assert.equal(pick(), "local");
  kernel.autonomy.updateConfig({ reviewerCostRank: ["expensive"] });
  assert.equal(pick(), "expensive");
});

test("cascade assigns directly by tier, open tasks and configuration order", async (context) => {
  const { kernel, member, task } = setup(context, { mockHandler: async () => '```keel-result\n{"submit":"done"}\n```' });
  member("expensive", 3);
  member("full", 0);
  member("loaded", 1);
  member("z-first", 1);
  member("a-second", 1);
  for (const owner of ["full", "full", "loaded"]) kernel.board.claimOwner(task().id, owner);
  kernel.runtime.registerAgent({ id: "unavailable", name: "offline", costTier: 0, adapter: "http-worker", role: "member", status: "idle", capabilities: [] });
  kernel.autonomy.updateConfig({ enabled: true, defaultSelfClaim: true, claimMode: "cascade", maxOpenCardsPerMember: 2 });
  const item = task();
  assert.equal(kernel.autonomy.triggerSwarmOffers(), 1);
  assert.equal(kernel.board.getItem(item.id)?.owner, "z-first");
  await kernel.runtime.waitIdle();
  assert.deepEqual(kernel.runtime.listRuns().map((run) => run.purpose), ["task"]);
  assert.ok(!kernel.board.listEvents(0, 100).some((event) => event.kind === "swarm.offered"));
});
