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
  return { kernel, member };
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
