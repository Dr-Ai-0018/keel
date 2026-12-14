import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createKernel } from "../src/kernel.ts";
import { formatContextPrompt } from "../src/adapters/cli-harness.ts";

function setup(t: TestContext, reply: (prompt: string) => string = () => "done") {
  const prompts: string[] = [];
  const kernel = createKernel({ dbPath: ":memory:" }, {
    autoWake: false,
    mockHandler: async (_agent, packet) => {
      const prompt = formatContextPrompt(packet);
      prompts.push(prompt);
      return reply(prompt);
    },
  });
  kernel.worktree.updateConfig({ enabled: false });
  kernel.db.exec("DELETE FROM agents");
  for (const id of ["author", "reviewer"]) {
    kernel.runtime.registerAgent({ id, name: id, role: "member", adapter: "mock", status: "idle", capabilities: [] });
  }
  t.after(() => kernel.close());
  return { kernel, prompts };
}

test("a member sees readable task facts instead of the card's internal data", async (t) => {
  const { kernel, prompts } = setup(t);
  const item = kernel.board.createItem({
    zone: "tasks", kind: "task", title: "Parse dates", summary: "Accept ISO dates", author: "human-owner",
    payload: {
      acceptanceCommand: "npm test",
      allowedPaths: ["src/date.ts", "tests/date.test.ts"],
      note: "Keep the old export",
      timeoutMs: 600_000,
      rejectionCount: 2,
      rejectionAuthor: "author",
      lastSubmission: { version: 3, commitSha: "deadbeef1234" },
      pendingEscalation: null,
      autonomy: { review: "peer", selfClaim: false },
    },
  });
  kernel.board.claimOwner(item.id, "author", "editing");
  await kernel.runtime.invokeAgent("author", "first", { sliceId: item.id, purpose: "task" });
  await kernel.runtime.invokeAgent("author", "second", { sliceId: item.id, purpose: "task", skipReview: true });

  const [first, second] = prompts;
  assert.ok(first!.includes("Acceptance command: npm test"));
  assert.ok(first!.includes("Allowed paths: src/date.ts, tests/date.test.ts"));
  assert.ok(first!.includes("Note: Keep the old export"));
  assert.ok(first!.includes("Time limit per run: 10 min"));
  assert.ok(first!.includes("Attempt: 1\n"));
  assert.ok(first!.includes("Review: your submission is reviewed before it is merged."));
  for (const hidden of ["Payload", "rejectionCount", "deadbeef1234", "pendingEscalation", "selfClaim"]) {
    assert.ok(!first!.includes(hidden), `prompt should not contain ${hidden}`);
  }
  assert.ok(first!.includes("Say what you changed, why you changed it that way, and what is still unresolved"));
  assert.ok(second!.includes("Attempt: 2 (1 earlier run on this task)"));
  assert.ok(second!.includes("Review: none; your submission is merged directly."));
});

test("a member sees the last five submissions, change requests and failed checks, and the full last review", async (t) => {
  const { kernel, prompts } = setup(t);
  const item = kernel.board.createItem({ zone: "tasks", kind: "task", title: "Fix totals", summary: "", author: "human-owner" });
  kernel.board.claimOwner(item.id, "author", "editing");
  const longComment = `Totals are still off by one. ${"Check the rounding in every branch. ".repeat(10)}END-OF-COMMENT`;
  kernel.board.submitItem(item.id, "author", "First try");
  kernel.board.reviewItem(item.id, "changes", "Missing tests", "reviewer");
  kernel.board.submitItem(item.id, "author", "Added tests");
  kernel.board.submitItem(item.id, "author", "Added tests");
  kernel.board.appendEvent("tianqing-secretary", "review.check",
    { command: "npm test", passed: false, exitCode: 1, outputTail: "ok 1\nnot ok 2 - totals add up\n" }, item.id);
  kernel.board.reviewItem(item.id, "changes", "自动验收没通过", "tianqing-secretary", { check: true });
  kernel.board.submitItem(item.id, "author", "Fixed rounding\nand totals");
  kernel.board.reviewItem(item.id, "changes", longComment, "reviewer");
  await kernel.runtime.invokeAgent("author", "go", { sliceId: item.id, purpose: "task" });

  const prompt = prompts[0]!;
  const history = prompt.split("# What Happened Before on This Task (oldest first)\n")[1]!.split("\n\n")[0]!.split("\n");
  assert.equal(history[0], "(1 earlier entry not shown; run `keel runs` to look them up.)");
  assert.deepEqual(history.slice(1).map((line) => line.slice(19)), [
    "reviewer requested changes: Missing tests",
    "author submitted: Added tests",
    "Acceptance check failed: npm test (exit code 1): not ok 2 - totals add up",
    "author submitted: Fixed rounding and totals",
    history[5]!.slice(19),
  ]);
  assert.ok(history[5]!.includes("reviewer requested changes: Totals are still off by one."));
  assert.ok(history[5]!.endsWith("…"));
  assert.ok(prompt.includes(`# Previous Review Feedback (Changes Requested)\n${longComment}`));
});
