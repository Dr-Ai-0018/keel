import fs from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { loadConfig, type KernelConfig } from "./config/index.ts";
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
  const secretary = new SecretaryService(db, board, bus);
  const runtime = new RuntimeService(db, board, config.defaultRunTimeoutMs, config.workspaceDir);
  const dispatcher = new MailAutoWakeDispatcher(board, bus, runtime, {
    enabled: options.autoWake ?? false,
    maxAutoWakeHops: options.maxAutoWakeHops ?? 4,
  });

  runtime.registerAdapter(new MockAdapter(options.mockHandler));
  runtime.registerAdapter(new CodexCliAdapter());
  runtime.registerAdapter(new ClaudeCliAdapter());
  runtime.registerAdapter(new AgyCliAdapter());
  runtime.registerAdapter(new GrokCliAdapter());
  runtime.registerAdapter(new DshCliAdapter());
  runtime.registerAdapter(new PiCliAdapter());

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
  });
  runtime.registerAgent({
    id: "claude-member",
    name: "Claude Code",
    adapter: "claude-cli",
    role: "member",
    capabilities: ["coding", "review", "frontend"],
    status: "idle",
  });
  runtime.registerAgent({
    id: "agy-member",
    name: "Antigravity CLI",
    adapter: "agy-cli",
    role: "member",
    capabilities: ["research", "coding", "multimodal"],
    status: "idle",
  });
  runtime.registerAgent({
    id: "grok-member",
    name: "Grok",
    adapter: "grok-cli",
    role: "member",
    capabilities: ["reasoning", "coding", "challenge"],
    status: "idle",
  });
  runtime.registerAgent({
    id: "dsh-member",
    name: "DeepSeek DSH",
    adapter: "dsh-cli",
    role: "member",
    capabilities: ["reasoning", "coding", "analysis"],
    status: "idle",
  });
  runtime.registerAgent({
    id: "pi-member",
    name: "Pi",
    adapter: "pi-cli",
    role: "member",
    capabilities: ["lightweight-coding", "scripting"],
    status: "idle",
  });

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
