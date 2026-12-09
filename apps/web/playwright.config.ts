import { defineConfig, devices } from "@playwright/test";

// Isolated ports so the smoke run never shares a ledger with a running dev:demo.
const KERNEL_PORT = 4319;
const WEB_PORT = 5174;

export default defineConfig({
  testDir: "./e2e",
  timeout: 45_000,
  fullyParallel: false,
  reporter: "list",
  use: {
    baseURL: `http://127.0.0.1:${WEB_PORT}`,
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
    {
      command: `npx vite --port ${WEB_PORT} --strictPort --host 127.0.0.1 --bypass-lock`,
      url: `http://127.0.0.1:${WEB_PORT}`,
      env: { KEEL_KERNEL_URL: `http://127.0.0.1:${KERNEL_PORT}` },
      reuseExistingServer: false,
      timeout: 30_000,
    },
  ],
});
