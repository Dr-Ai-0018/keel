import { defineConfig, devices } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";

// Isolated ports so the smoke run never shares a ledger with a running dev:demo.
const KERNEL_PORT = 4319;
const WEB_PORT = 5174;
const PROJECT_PORT = 4320;
const PROJECT_WEB_PORT = 5175;
// Git must not discover the source repository above the test workspace.
const projectDir = path.join(tmpdir(), `keel-web-project-${randomUUID()}`);

function webServer(port: number, kernelPort: number) {
  return {
    command: `npx vite --port ${port} --strictPort --host 127.0.0.1 --bypass-lock`,
    url: `http://127.0.0.1:${port}`,
    env: { KEEL_KERNEL_URL: `http://127.0.0.1:${kernelPort}` },
    reuseExistingServer: false,
    timeout: 30_000,
  };
}

export default defineConfig({
  testDir: "./e2e",
  outputDir: path.join(tmpdir(), `keel-web-results-${randomUUID()}`),
  timeout: 45_000,
  fullyParallel: false,
  reporter: "list",
  use: {
    baseURL: `http://127.0.0.1:${WEB_PORT}`,
    locale: "zh-CN",
    viewport: { width: 1440, height: 900 },
    trace: "retain-on-failure",
  },
  projects: [
    {
      name: "chromium",
      // KEEL_E2E_CHANNEL=msedge (or chrome) runs on an installed browser instead of Playwright's bundled one.
      use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 }, channel: process.env.KEEL_E2E_CHANNEL || undefined },
    },
  ],
  webServer: [
    {
      command: "node ../../packages/kernel/src/demo.ts",
      url: `http://127.0.0.1:${KERNEL_PORT}/api/agents`,
      env: { KEEL_PORT: String(KERNEL_PORT), KEEL_DEMO_INTERVAL_MS: "60000" },
      reuseExistingServer: false,
      timeout: 30_000,
    },
    webServer(WEB_PORT, KERNEL_PORT),
    {
      command: "node ../../packages/kernel/src/index.ts",
      url: `http://127.0.0.1:${PROJECT_PORT}/api/health`,
      env: {
        KEEL_HOST: "127.0.0.1",
        KEEL_PORT: String(PROJECT_PORT),
        KEEL_DB_PATH: path.join(projectDir, "keel.sqlite"),
        KEEL_WORKSPACE_DIR: path.join(projectDir, "workspace"),
        KEEL_AGENTS_CONFIG: path.join(import.meta.dirname, "e2e/local-agents.json"),
        KEEL_AUTO_WAKE: "0",
      },
      reuseExistingServer: false,
      timeout: 30_000,
    },
    webServer(PROJECT_WEB_PORT, PROJECT_PORT),
  ],
});
