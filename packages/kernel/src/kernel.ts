import fs from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { loadConfig, type KernelConfig } from "./config/index.ts";
import { loadAgentsConfig } from "./config/agents.ts";
import { openDatabase } from "./infrastructure/sqlite.ts";
import { KernelEventBus } from "./services/event-bus.ts";
import { BlackboardService } from "./services/blackboard.ts";
import { SecretaryService } from "./services/secretary.ts";
import { RuntimeService } from "./services/runtime.ts";
import { MailAutoWakeDispatcher } from "./services/dispatcher.ts";
import { MockAdapter, type MockHandler } from "./adapters/mock.ts";
import { ClaudeCliAdapter, CodexCliAdapter } from "./adapters/cli-harness.ts";
import { AgyCliAdapter, DshCliAdapter, GrokCliAdapter, PiCliAdapter } from "./adapters/extra-harnesses.ts";

export interface KeelKernel {
  config: KernelConfig;
  db: DatabaseSync;
  bus: KernelEventBus;
  board: BlackboardService;
  secretary: SecretaryService;
  runtime: RuntimeService;
  dispatcher: MailAutoWakeDispatcher;
  close(): void;
}

export function createKernel(
  overrides: Partial<KernelConfig> = {},
  options: { mockHandler?: MockHandler; autoWake?: boolean; maxAutoWakeHops?: number } = {},
): KeelKernel {
  const config = loadConfig(overrides);
  fs.mkdirSync(config.workspaceDir, { recursive: true });
  const db = openDatabase(config.dbPath);
  const bus = new KernelEventBus();
  const board = new BlackboardService(db, bus);
  board.migrateLegacyKeelNodes();
  const secretary = new SecretaryService(db, board, bus);
  const runtime = new RuntimeService(
    db,
    board,
    config.defaultRunTimeoutMs,
    config.workspaceDir,
    `http://${config.host}:${config.port}`,
  );
  const defaultAutoWake =
    process.env.KEEL_AUTO_WAKE !== undefined
      ? process.env.KEEL_AUTO_WAKE !== "0" && process.env.KEEL_AUTO_WAKE !== "false"
      : config.dbPath !== ":memory:";
  const dispatcher = new MailAutoWakeDispatcher(board, bus, runtime, {
    enabled: options.autoWake ?? defaultAutoWake,
    maxAutoWakeHops: options.maxAutoWakeHops ?? 4,
  });

  runtime.registerAdapter(new MockAdapter(options.mockHandler));
  runtime.registerAdapter(new CodexCliAdapter());
  runtime.registerAdapter(new ClaudeCliAdapter());
  runtime.registerAdapter(new AgyCliAdapter());
  runtime.registerAdapter(new GrokCliAdapter());
  runtime.registerAdapter(new DshCliAdapter());
  runtime.registerAdapter(new PiCliAdapter());

  const configuredAgents = loadAgentsConfig(config.agentsConfigPath, config.defaultRunTimeoutMs);
  for (const agent of configuredAgents) {
    runtime.registerAgent(agent);
  }
  board.migrateLegacyDoneTasks();
  runtime.recoverInterruptedRuns();

  return {
    config,
    db,
    bus,
    board,
    secretary,
    runtime,
    dispatcher,
    close() {
      dispatcher.dispose();
      secretary.dispose();
      db.close();
    },
  };
}
