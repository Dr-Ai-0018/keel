import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { createKernel } from "../src/kernel.ts";

function git(cwd: string, ...args: string[]) {
  execFileSync("git", ["-c", "user.name=Tester", "-c", "user.email=test@example.org", ...args], { cwd, windowsHide: true });
}

function setup(context: TestContext, change: (cwd: string, attempt: number) => void) {
  const runs: string[] = [];
  const kernel = createKernel({ dbPath: ":memory:" }, { autoWake: false, mockHandler: async (agent, packet, options) => {
    runs.push(agent.id);
    if (agent.id === "reviewer") {
      await kernel.autonomy.submitPeerReview(packet.slice!.id, agent.id, "approve", "ok");
      return "approved";
    }
    change(options.cwd, runs.length);
    return '```keel-result\n{"submit":"draft"}\n```';
  } });
  context.after(async () => {
    kernel.autonomy.dispose();
    await kernel.runtime.waitIdle();
    kernel.close();
  });
  kernel.db.exec("DELETE FROM agents WHERE role = 'member'");
  for (const id of ["author", "reviewer"]) {
    kernel.runtime.registerAgent({ id, name: id, role: "member", adapter: "mock", status: "idle", capabilities: [] });
  }
  const root = kernel.runtime.getWorkspaceDir();
  git(root, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(root, "original.txt"), "original");
  git(root, "add", ".");
  git(root, "commit", "-qm", "initial");
  kernel.autonomy.updateConfig({ enabled: true, defaultReview: "peer", maxRejectionsBeforeEscalate: 1 });
  const submit = async (payload: Record<string, unknown>, skipReview = false) => {
    const item = kernel.board.createItem({ zone: "tasks", kind: "task", title: "Update files", summary: "", author: "human-owner", payload });
    kernel.runtime.assignItem(item.id, "author", { skipReview });
    await kernel.runtime.waitIdle();
    return kernel.board.getItem(item.id)!;
  };
  return { kernel, root, runs, submit };
}

test("out-of-scope commits, renames and untracked files are rejected before any model check", async (context) => {
  const { kernel, runs, submit } = setup(context, (cwd) => {
    fs.mkdirSync(path.join(cwd, "src"), { recursive: true });
    git(cwd, "mv", "original.txt", "src/moved.txt");
    git(cwd, "commit", "-qm", "move");
    fs.mkdirSync(path.join(cwd, "src-other"), { recursive: true });
    fs.writeFileSync(path.join(cwd, "src-other", "笔记 1.txt"), "other");
    fs.writeFileSync(path.join(cwd, "new.ts"), "ok");
    fs.writeFileSync(path.join(cwd, "notes.txt"), "outside");
    git(cwd, "add", "notes.txt");
  });
  kernel.autonomy.updateConfig({ selfCheckAdapters: ["mock"] });
  const item = await submit({ allowedPaths: ["src/", "**/*.ts"] });
  assert.deepEqual(runs, ["author"]);
  assert.equal(item.payload.rejectionCount, 1);
  const reasons = kernel.board.rejectionReasons(item.id).join("\n");
  for (const file of ["original.txt", "src-other/笔记 1.txt", "notes.txt"]) assert.ok(reasons.includes(file), reasons);
  assert.doesNotMatch(reasons, /moved.txt|new.ts/);
  assert.equal(kernel.board.listItems({ zone: "divergences" }).length, 1);
});

test("an out-of-scope edit cannot be merged by skipping review", async (context) => {
  const { root, submit } = setup(context, (cwd) => fs.writeFileSync(path.join(cwd, "original.txt"), "changed"));
  const item = await submit({ allowedPaths: ["src"] }, true);
  assert.equal(item.payload.rejectionCount, 1);
  assert.equal(fs.readFileSync(path.join(root, "original.txt"), "utf8"), "original");
});

test("a self-check cannot introduce out-of-scope changes before peer review", async (context) => {
  const { kernel, submit, runs } = setup(context, (cwd, attempt) => {
    fs.writeFileSync(path.join(cwd, attempt === 1 ? "ok.ts" : "other.txt"), "changed");
  });
  kernel.autonomy.updateConfig({ selfCheckAdapters: ["mock"] });
  const item = await submit({ allowedPaths: ["*.ts"] });
  assert.deepEqual(runs, ["author", "author"]);
  assert.equal(item.payload.rejectionCount, 1);
});

test("path prefixes and globs allow matching edits and an empty list imposes no check", async (context) => {
  const { submit, runs } = setup(context, (cwd) => {
    fs.mkdirSync(path.join(cwd, "src", "nested"), { recursive: true });
    fs.writeFileSync(path.join(cwd, "src", "nested", "file.md"), "ok");
    fs.writeFileSync(path.join(cwd, "original.txt"), "ok");
  });
  for (const allowedPaths of [["src", "**/*.txt"], [], undefined]) {
    const item = await submit({ allowedPaths });
    assert.equal(item.status, "resolved");
  }
  assert.deepEqual(runs, ["author", "reviewer", "author", "reviewer", "author", "reviewer"]);
});

test("shared directories include commits created during the task", async (context) => {
  const { submit } = setup(context, (cwd) => {
    fs.writeFileSync(path.join(cwd, "original.txt"), "changed");
    git(cwd, "commit", "-qam", "update");
  });
  const item = await submit({ allowedPaths: ["src"], autonomy: { useWorktree: false } });
  assert.equal(item.payload.rejectionCount, 1);
});

test("the author can correct a scope violation before peer review", async (context) => {
  const { kernel, runs, submit } = setup(context, (cwd, attempt) => {
    fs.writeFileSync(path.join(cwd, "original.txt"), attempt === 1 ? "wrong" : "original");
    fs.writeFileSync(path.join(cwd, "ok.ts"), "ok");
  });
  kernel.autonomy.updateConfig({ maxRejectionsBeforeEscalate: 2 });
  const item = await submit({ allowedPaths: ["*.ts"] });
  assert.deepEqual(runs, ["author", "author", "reviewer"]);
  assert.equal(item.status, "resolved");
  assert.match(kernel.board.rejectionReasons(item.id)[0]!, /original.txt/);
});

test("an unreadable Git scope goes to a human without counting a rejection", async (context) => {
  const { kernel, submit, runs } = setup(context, () => {});
  const author = kernel.runtime.getAgent("author")!;
  kernel.runtime.registerAgent({ ...author, cwd: path.join(kernel.runtime.getWorkspaceDir(), "missing") });
  const item = await submit({ allowedPaths: ["src"] }, true);
  assert.equal(item.ownerState, "reviewing");
  assert.deepEqual(runs, ["author"]);
  assert.equal(kernel.board.rejectionReasons(item.id).length, 0);
  assert.equal(kernel.board.listItems({ zone: "divergences" }).length, 1);
});
