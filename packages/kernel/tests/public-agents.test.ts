import assert from "node:assert/strict";
import test from "node:test";
import type { AddressInfo } from "node:net";
import { createKernel } from "../src/kernel.ts";
import { createHttpServer } from "../src/api/server.ts";

test("the member list never returns launch settings", async (context) => {
  const kernel = createKernel({ dbPath: ":memory:" }, { autoWake: false });
  const server = createHttpServer(kernel);
  context.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    kernel.close();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const fakeKey = "sk-test-not-a-real-key-0000";
  const hostPath = "C:/private/member-home";
  kernel.runtime.registerAgent({
    id: "configured-member",
    name: "Configured",
    adapter: "mock",
    role: "member",
    capabilities: ["coding"],
    status: "idle",
    costTier: 1,
    command: `${hostPath}/bin/cli.exe`,
    extraArgs: ["--api-key", fakeKey],
    env: { EXAMPLE_API_KEY: fakeKey, CONFIG_DIR: hostPath },
    cwd: hostPath,
    defaultTimeoutMs: 60_000,
  });

  const res = await fetch(`${baseUrl}/api/agents`);
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.ok(!text.includes(fakeKey), "the key must not reach the workbench");
  assert.ok(!text.includes(hostPath), "host paths must not reach the workbench");

  const member = (JSON.parse(text) as { agents: Array<Record<string, unknown>> }).agents
    .find((agent) => agent.id === "configured-member");
  assert.ok(member);
  for (const field of ["env", "command", "extraArgs", "cwd"]) assert.equal(member[field], undefined, field);
  assert.equal(member.name, "Configured");
  assert.equal(member.costTier, 1);
  assert.equal(member.defaultTimeoutMs, 60_000);

  // The kernel itself still has the settings it needs to launch the member.
  assert.equal(kernel.runtime.getAgent("configured-member")?.env?.EXAMPLE_API_KEY, fakeKey);
});
