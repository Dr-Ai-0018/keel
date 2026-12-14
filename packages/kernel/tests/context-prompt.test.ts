import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import type { AddressInfo } from "node:net";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { createKernel } from "../src/kernel.ts";
import { createHttpServer } from "../src/api/server.ts";
import { formatContextPrompt } from "../src/adapters/cli-harness.ts";

const execFileAsync = promisify(execFile);
const cliEntry = path.resolve(import.meta.dirname, "../src/cli/index.ts");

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

test("keel runs lists the runs on the current task and keel run prints one run in full", async (t) => {
  const outputs: string[] = [];
  let firstRunId = "";
  const kernel = createKernel({ dbPath: ":memory:" }, {
    autoWake: false,
    mockHandler: async (agent, packet, options) => {
      if (agent.id === "reviewer") return `Reviewer notes line one\nline two ${"x".repeat(200)}`;
      assert.ok(formatContextPrompt(packet).includes("keel runs, then keel run <runId>"));
      const env = { ...process.env, ...options.envOverrides };
      for (const args of [["runs"], ["run", firstRunId]]) {
        outputs.push((await execFileAsync(process.execPath, [cliEntry, ...args], { env, encoding: "utf8" })).stdout);
      }
      return "author output";
    },
  });
  kernel.worktree.updateConfig({ enabled: false });
  kernel.db.exec("DELETE FROM agents");
  for (const id of ["author", "reviewer"]) {
    kernel.runtime.registerAgent({ id, name: id, role: "member", adapter: "mock", status: "idle", capabilities: [] });
  }
  const server = createHttpServer(kernel);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  kernel.runtime.setKeelUrl(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    kernel.close();
  });
  const item = kernel.board.createItem({ zone: "tasks", kind: "task", title: "Look back", summary: "", author: "human-owner" });
  const other = kernel.board.createItem({ zone: "tasks", kind: "task", title: "Elsewhere", summary: "", author: "human-owner" });
  firstRunId = (await kernel.runtime.invokeAgent("reviewer", "check", { sliceId: item.id, purpose: "task" })).runId;
  await kernel.runtime.invokeAgent("reviewer", "unrelated", { sliceId: other.id, purpose: "task" });
  const authorRun = await kernel.runtime.invokeAgent("author", "work", { sliceId: item.id, purpose: "task" });

  const listed = outputs[0]!.trim().split("\n");
  assert.equal(listed.length, 2);
  assert.match(listed[0]!, new RegExp(`^${firstRunId}  reviewer  task  finished  \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d:\\d\\d  Reviewer notes line one line two x+…$`));
  assert.match(listed[1]!, new RegExp(`^${authorRun.runId}  author  task  running  `));
  assert.ok(outputs[1]!.startsWith(`${firstRunId}  reviewer  task  finished`));
  assert.ok(outputs[1]!.includes(`\n\nReviewer notes line one\nline two ${"x".repeat(200)}`));
});
