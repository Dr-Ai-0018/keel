import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import test from "node:test";
import { runAcceptanceCommand } from "../src/infrastructure/process-runner.ts";

test("acceptance timeout stops the process tree and fails without waiting for close", async (t) => {
  const child = Object.assign(new EventEmitter(), { pid: 45678, kill: () => true });
  const spawn = t.mock.method(childProcess, "spawn", () => child);
  const taskkill = t.mock.method(childProcess, "spawnSync", () => ({ status: 0 }));
  const kill = t.mock.method(process, "kill", () => true);
  syncBuiltinESMExports();
  try {
    const result = await Promise.race([
      runAcceptanceCommand("check", process.cwd(), 10),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 500)),
    ]);
    assert.ok(result, "the shell never emitted close");
    assert.equal(result.passed, false);
    assert.equal(result.exitCode, null);
    assert.match(result.output, /超时/);
    if (process.platform === "win32") {
      assert.deepEqual(taskkill.mock.calls[0]?.arguments[1], ["/PID", String(child.pid), "/T", "/F"]);
    } else {
      const options = spawn.mock.calls[0]?.arguments[1] as childProcess.SpawnOptions;
      assert.equal(options.detached, true);
      assert.deepEqual(kill.mock.calls[0]?.arguments, [-child.pid, "SIGKILL"]);
    }
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});
