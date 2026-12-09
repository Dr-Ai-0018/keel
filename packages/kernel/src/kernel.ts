import fs from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { loadConfig, type KernelConfig } from "./config/index.ts";
import { openDatabase } from "./infrastructure/sqlite.ts";
import { KernelEventBus } from "./services/event-bus.ts";
import { BlackboardService } from "./services/blackboard.ts";
import { SecretaryService } from "./services/secretary.ts";
import { RuntimeService } from "./services/runtime.ts";
import { MockAdapter, type MockHandler } from "./adapters/mock.ts";
import { ClaudeCliAdapter, CodexCliAdapter } from "./adapters/cli-harness.ts";

export interface KeelKernel {
  config: KernelConfig;
  db: DatabaseSync;
  bus: KernelEventBus;
  board: BlackboardService;
  secretary: SecretaryService;
  runtime: RuntimeService;
  close(): void;
}

export function createKernel(
  overrides: Partial<KernelConfig> = {},
  options: { mockHandler?: MockHandler } = {},
): KeelKernel {
  const config = loadConfig(overrides);
  fs.mkdirSync(config.workspaceDir, { recursive: true });
  const db = openDatabase(config.dbPath);
  const bus = new KernelEventBus();
  const board = new BlackboardService(db, bus);
  const secretary = new SecretaryService(db, board, bus);
  const runtime = new RuntimeService(db, board, config.defaultRunTimeoutMs, config.workspaceDir);

  runtime.registerAdapter(new MockAdapter(options.mockHandler));
  runtime.registerAdapter(new CodexCliAdapter());
  runtime.registerAdapter(new ClaudeCliAdapter());

  runtime.registerAgent({
    id: "tianqing-secretary",
    name: "天晴小秘书",
    adapter: "mock",
    role: "secretary",
    capabilities: ["coordination", "briefing", "sovereign-handoff"],
    status: "idle",
  });
  runtime.registerAgent({
    id: "codex-member",
    name: "Codex",
    adapter: "codex-cli",
    role: "member",
    capabilities: ["coding", "architecture", "cli-execution"],
    status: "idle",
    command: "codex",
  });
  runtime.registerAgent({
    id: "claude-member",
    name: "Claude Code",
    adapter: "claude-cli",
    role: "member",
    capabilities: ["coding", "review", "frontend"],
    status: "idle",
    command: "claude",
  });

  return {
    config,
    db,
    bus,
    board,
    secretary,
    runtime,
    close() {
      secretary.dispose();
      db.close();
    },
  };
}
