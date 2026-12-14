import assert from "node:assert/strict";
import os from "node:os";
import test from "node:test";
import { buildAcceptanceEnv, runAcceptanceCommand, taskkillPath } from "../src/infrastructure/process-runner.ts";

const fakeKey = "sk-test-acceptance-not-real-1234";

function withHostSecret(context: test.TestContext): void {
  const previous = process.env.EXAMPLE_PROVIDER_API_KEY;
  process.env.EXAMPLE_PROVIDER_API_KEY = fakeKey;
  context.after(() => {
    if (previous === undefined) delete process.env.EXAMPLE_PROVIDER_API_KEY;
    else process.env.EXAMPLE_PROVIDER_API_KEY = previous;
  });
}

test("acceptance commands get a minimal environment without host keys", async (context) => {
  withHostSecret(context);
  const env = buildAcceptanceEnv();
  assert.equal(env.EXAMPLE_PROVIDER_API_KEY, undefined);
  assert.equal(env.CI, "1");

  const script = "console.log(process.env.EXAMPLE_PROVIDER_API_KEY ? 'key-visible' : 'key-hidden')";
  const result = await runAcceptanceCommand(`node -e "${script}"`, os.tmpdir(), 30_000);
  assert.equal(result.passed, true, result.output);
  assert.match(result.output, /key-hidden/);
});

test("acceptance output hides host secrets that still get printed", async (context) => {
  withHostSecret(context);
  const result = await runAcceptanceCommand(`echo leaked ${fakeKey}`, os.tmpdir(), 30_000);
  assert.ok(!result.output.includes(fakeKey), result.output);
  assert.match(result.output, /leaked \[已隐藏\]/);
});

test("stopping a process on Windows uses the system folder from the environment", () => {
  assert.equal(taskkillPath({ SystemRoot: "D:\\Windows" }), "D:\\Windows\\System32\\taskkill.exe");
  assert.equal(taskkillPath({ SYSTEMROOT: "E:\\WinNT\\" }), "E:\\WinNT\\System32\\taskkill.exe");
  assert.equal(taskkillPath({}), "C:\\Windows\\System32\\taskkill.exe");
});