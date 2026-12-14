import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { loadConfig, type KernelConfig } from "./config/index.ts";
import { loadProjectConfig } from "./config/agents.ts";
import { openDatabase } from "./infrastructure/sqlite.ts";
import { KernelEventBus } from "./services/event-bus.ts";
import { BlackboardService } from "./services/blackboard.ts";
import { SecretaryService } from "./services/secretary.ts";
import { RuntimeService } from "./services/runtime.ts";
import { MailAutoWakeDispatcher } from "./services/dispatcher.ts";
import { BudgetService } from "./services/budget.ts";
import { WorktreeService } from "./services/worktree.ts";
import { FILE_CHECK_INTERVAL_MS, FileRadar } from "./services/file-radar.ts";
import { AutonomyService } from "./services/autonomy.ts";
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
  budget: BudgetService;
  worktree: WorktreeService;
  radar: FileRadar;
  autonomy: AutonomyService;
  close(): void;
}

export function createKernel(
  overrides: Partial<KernelConfig> = {},
  options: {
    mockHandler?: MockHandler;
    autoWake?: boolean;
    maxAutoWakeHops?: number;
    /** How often running cards' working copies are checked for changed files. */
    fileCheckIntervalMs?: number;
  } = {},
): KeelKernel {
  const config = loadConfig(overrides);
  // An in-memory kernel (tests, probes) is throwaway: unless a workspace is given explicitly it gets
  // its own temp workspace, removed on close() together with any worktrees made next to it. This keeps
  // throwaway kernels from creating worktrees and branches inside whatever repository cwd happens to be.
  const ephemeralWorkspace =
    config.dbPath === ":memory:" && overrides.workspaceDir === undefined && !process.env.KEEL_WORKSPACE_DIR
      ? fs.mkdtempSync(path.join(os.tmpdir(), "keel-ephemeral-"))
      : null;
  if (ephemeralWorkspace) {
    config.workspaceDir = ephemeralWorkspace;
  }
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

  const projectConfig = loadProjectConfig(config.agentsConfigPath, config.defaultRunTimeoutMs);
  const budget = new BudgetService(db, board, projectConfig.budget);
  const worktree = new WorktreeService(board, projectConfig.worktree);
  const autonomy = new AutonomyService(
    db,
    board,
    bus,
    runtime,
    budget,
    worktree,
    projectConfig.autonomy,
  );

  runtime.setBudgetService(budget);
  runtime.setWorktreeService(worktree);
  const radar = new FileRadar(board, bus, worktree, options.fileCheckIntervalMs ?? FILE_CHECK_INTERVAL_MS);
  runtime.setFileRadar(radar);
  runtime.setAutoApproveSubtasksProvider(() => autonomy.getConfig().autoApproveSubtasks);
  runtime.setOnSubmit((ctx, summary) => autonomy.submitRun(ctx, summary));
  secretary.setOnSovereignDecided((divergence, input) =>
    autonomy.applyEscalatedDivergenceDecision(divergence, input),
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

  for (const agent of projectConfig.agents) {
    runtime.registerAgent(config.demo ? { ...agent, adapter: "mock" } : agent);
  }
  board.migrateLegacyDoneTasks();
  // Before interrupted checks start again, so their new throwaway copies are not removed.
  worktree.recoverAfterRestart(config.workspaceDir);
  radar.recoverAfterRestart();
  runtime.recoverInterruptedRuns();
  if (projectConfig.autonomy.claimMode === "cascade") autonomy.scheduleSwarmCheck();

  return {
    config,
    db,
    bus,
    board,
    secretary,
    runtime,
    dispatcher,
    budget,
    worktree,
    radar,
    autonomy,
    close() {
      radar.dispose();
      autonomy.dispose();
      dispatcher.dispose();
      secretary.dispose();
      db.close();
      if (ephemeralWorkspace) {
        // On Windows a just-finished child process (e.g. git) can briefly hold the directory.
        const options = { recursive: true, force: true, maxRetries: 5, retryDelay: 100 } as const;
        for (const dir of [ephemeralWorkspace, `${ephemeralWorkspace}-worktrees`]) {
          try {
            fs.rmSync(dir, options);
          } catch {
            setTimeout(() => void fs.promises.rm(dir, { ...options, maxRetries: 20 }).catch(() => {}), 500);
          }
        }
      }
    },
  };
}
