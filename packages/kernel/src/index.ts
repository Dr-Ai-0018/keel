import { createKernel } from "./kernel.ts";
import { createHttpServer } from "./api/server.ts";

const kernel = createKernel();
const server = createHttpServer(kernel);

server.listen(kernel.config.port, kernel.config.host, () => {
  console.log(`Keel Kernel listening at http://${kernel.config.host}:${kernel.config.port}`);
  console.log(`SQLite blackboard: ${kernel.config.dbPath}`);
});

function shutdown(): void {
  server.close(() => {
    kernel.close();
    process.exit(0);
  });
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
