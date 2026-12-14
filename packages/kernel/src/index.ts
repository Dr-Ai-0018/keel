import { createKernel } from "./kernel.ts";
import { logStoragePaths } from "./config/index.ts";
import { createHttpServer } from "./api/server.ts";
import { prepareHumanToken } from "./api/human-token.ts";

const kernel = createKernel();
const humanToken = prepareHumanToken(kernel.config.port);
const server = createHttpServer(kernel, { humanToken: humanToken.token });

server.listen(kernel.config.port, kernel.config.host, () => {
  console.log(`Keel Kernel listening at http://${kernel.config.host}:${kernel.config.port}`);
  logStoragePaths(kernel.config);
  console.log(`Human token: ${humanToken.file} (the web dev server reads it; other pages cannot act as you)`);
});

function shutdown(): void {
  server.close(() => {
    kernel.close();
    process.exit(0);
  });
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
