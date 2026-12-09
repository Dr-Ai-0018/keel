import fs from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { JsonlStreamParser, type JsonlLineEvent } from "./jsonl-stream.ts";

export interface ManagedRunOptions {
  command: string;
  args: string[];
  cwd: string;
  timeoutMs: number;
  envOverrides?: Record<string, string>;
  onJsonlEvent?: (event: JsonlLineEvent) => void;
}

export interface ManagedRunResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  events: JsonlLineEvent[];
  stderr: string;
}

const MAX_STDERR_CHARS = 64_000;

function buildSafeEnv(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    PYTHONUTF8: "1",
    PYTHONIOENCODING: "utf-8",
    NO_COLOR: "1",
    GIT_TERMINAL_PROMPT: "0",
    GCM_INTERACTIVE: "Never",
    NPM_CONFIG_UPDATE_NOTIFIER: "false",
    ...overrides,
  };
}

export function terminateProcessTree(pid: number | undefined): void {
  if (!pid || pid <= 0) {
    return;
  }
  if (process.platform === "win32") {
    try {
      spawnSync("C:\\Windows\\System32\\taskkill.exe", ["/PID", String(pid), "/T", "/F"], {
        shell: false,
        windowsHide: true,
        stdio: "ignore",
        timeout: 5000,
      });
    } catch {
      // Fallback handled by caller's child.kill("SIGKILL")
    }
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Process already exited
    }
  }
}

export function runManagedJsonlProcess(options: ManagedRunOptions): Promise<ManagedRunResult> {
  if (!fs.existsSync(options.cwd)) {
    return Promise.reject(new Error(`Working directory does not exist: ${options.cwd}`));
  }
  return new Promise((resolve, reject) => {
    const child = spawn(options.command, options.args, {
      cwd: options.cwd,
      env: buildSafeEnv(options.envOverrides),
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
      windowsHide: true,
      detached: process.platform !== "win32",
    });

    const parser = new JsonlStreamParser();
    const events: JsonlLineEvent[] = [];
    let stderr = "";
    let timedOut = false;
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        timedOut = true;
        terminateProcessTree(child.pid);
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
      }
    }, options.timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      for (const item of parser.push(chunk)) {
        events.push(item);
        options.onJsonlEvent?.(item);
      }
    });

    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < MAX_STDERR_CHARS) {
        stderr += chunk.toString("utf8");
      }
    });

    child.on("error", (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    });

    child.on("close", (exitCode, signal) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        for (const item of parser.flush()) {
          events.push(item);
          options.onJsonlEvent?.(item);
        }
        resolve({
          exitCode,
          signal,
          timedOut,
          events,
          stderr: stderr.trim(),
        });
      }
    });
  });
}
