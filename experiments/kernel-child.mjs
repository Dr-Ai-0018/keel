import { once } from "node:events";
import { createHttpServer } from "../packages/kernel/src/api/server.ts";
import { createKernel } from "../packages/kernel/src/kernel.ts";
import { ClaudeCliAdapter, CodexCliAdapter } from "../packages/kernel/src/adapters/cli-harness.ts";
import { AgyCliAdapter, DshCliAdapter, GrokCliAdapter, PiCliAdapter } from "../packages/kernel/src/adapters/extra-harnesses.ts";
import { isActiveRun } from "./common.mjs";
import { mockLedgerlite } from "./mock-ledgerlite.mjs";
import { observeAdapterModels } from "./models.mjs";
import { mockTrial } from "./mock-trial.mjs";
import { takeTrialEnv } from "./members.mjs";

async function main() {
  const mock = process.argv.includes("--mock");
  const trial = process.argv.includes("--trial");
  const scoped = trial ? takeTrialEnv(process.env) : new Map();
  const mockHandler = trial ? mockTrial : mockLedgerlite;
  const kernel = createKernel({}, mock ? { mockHandler } : {});
  if (!mock) {
    const adapters = [ClaudeCliAdapter, AgyCliAdapter, GrokCliAdapter, DshCliAdapter, PiCliAdapter];
    if (trial) adapters.push(CodexCliAdapter);
    for (const Adapter of adapters) {
      const adapter = observeAdapterModels(new Adapter(), kernel.board);
      kernel.runtime.registerAdapter({
        kind: adapter.kind,
        invoke(agent, packet, options) {
          const envOverrides = { ...scoped.get(agent.id), ...options.envOverrides };
          return adapter.invoke(agent, packet, { ...options, envOverrides });
        },
      });
    }
  }
  const recommendations = new Set();
  const invoke = kernel.runtime.invokeDirectForSecretary.bind(kernel.runtime);
  kernel.runtime.invokeDirectForSecretary = async (...args) => {
    const pending = invoke(...args);
    recommendations.add(pending);
    try {
      return await pending;
    } finally {
      recommendations.delete(pending);
    }
  };
  const server = createHttpServer(kernel);
  if (process.argv.includes("--observe-submit")) {
    server.prependListener("request", (req, res) => {
      const match = req.method === "POST" && /^\/api\/runs\/(run_[a-f0-9]+)\/submit$/.exec(req.url ?? "");
      if (!match) return;
      res.once("finish", () => {
        if (res.statusCode >= 200 && res.statusCode < 300 && process.connected) {
          process.send({ callbackSubmit: match[1] });
        }
      });
    });
  }
  server.listen(kernel.config.port, kernel.config.host);
  await once(server, "listening");
  process.send({ port: server.address().port });

  let stopping = false;
  function quiesce() {
    kernel.dispatcher.setEnabled(false);
    kernel.autonomy?.dispose();
  }

  async function shutdown() {
    if (stopping) return;
    stopping = true;
    quiesce();
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    for (const run of kernel.runtime.listRuns({ limit: 200 }).filter(isActiveRun)) {
      if (run.purpose === "recommend" || run.submitted) continue;
      try {
        kernel.runtime.cancelRun(run.runId, "experiment-cleanup");
      } catch (error) {
        if (error.code !== "RUN_NOT_CANCELLABLE") throw error;
      }
    }
    await Promise.all([kernel.runtime.waitIdle(), Promise.allSettled(recommendations)]);
    await closed;
    kernel.close();
    if (process.connected) process.disconnect();
  }
  process.on("message", (message) => {
    if (message === "stop") void shutdown();
    if (message === "quiesce") {
      quiesce();
      process.send?.("quiesced");
    }
  });
  process.on("disconnect", () => void shutdown());
}

main().catch(() => {
  process.send?.({ failed: true });
  process.exitCode = 1;
  if (process.connected) process.disconnect();
});
