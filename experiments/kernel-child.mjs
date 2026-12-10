import { once } from "node:events";
import { createHttpServer } from "../packages/kernel/src/api/server.ts";
import { createKernel } from "../packages/kernel/src/kernel.ts";
import { isActiveRun } from "./common.mjs";
import { mockLedgerlite } from "./mock-ledgerlite.mjs";

async function main() {
  const kernel = createKernel({}, process.argv.includes("--mock") ? { mockHandler: mockLedgerlite } : {});
  const server = createHttpServer(kernel);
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
      kernel.runtime.cancelRun(run.runId, "experiment-cleanup");
    }
    await kernel.runtime.waitIdle();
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
