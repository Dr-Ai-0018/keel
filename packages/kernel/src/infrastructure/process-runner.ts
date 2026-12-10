import fs from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { getDotEnvLoadedKeys } from "../config/index.ts";
import { JsonlStreamParser, type JsonlLineEvent } from "./jsonl-stream.ts";

export interface ManagedRunOptions {
  command: string;
  args: string[];
  cwd: string;
  timeoutMs: number;
  stdinText?: string;
  signal?: AbortSignal;
  envOverrides?: Record<string, string>;
  onJsonlEvent?: (event: JsonlLineEvent) => void;
}

export interface ManagedRunResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  cancelled: boolean;
  events: JsonlLineEvent[];
  stderr: string;
}

const MAX_STDERR_CHARS = 64_000;

const ALLOWED_ENV_EXACT = new Set([
  "PATH",
  "PATHEXT",
  "COMSPEC",
  "SYSTEMROOT",
  "WINDIR",
  "OS",
  "TEMP",
  "TMP",
  "TMPDIR",
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "APPDATA",
  "LOCALAPPDATA",
  "PROGRAMDATA",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "COMMONPROGRAMFILES",
  "NUMBER_OF_PROCESSORS",
  "PROCESSOR_ARCHITECTURE",
  "USER",
  "USERNAME",
  "LOGNAME",
  "SHELL",
  "TERM",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "XAI_API_KEY",
  "DSH_API_KEY",
  "DEEPSEEK_API_KEY",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
]);

const ALLOWED_ENV_PREFIXES = [
  "XDG_",
  "CLAUDE_",
  "CODEX_",
  "GROK_",
  "DSH_",
  "PI_",
  "AGY_",
  "GEMINI_",
  "ANTHROPIC_",
  "OPENAI_",
  "NPM_CONFIG_",
  "PNPM_",
  "GIT_",
];

export function buildSafeEnv(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  const dotEnvKeys = getDotEnvLoadedKeys();
  const env: NodeJS.ProcessEnv = {};

  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) {
      continue;
    }
    if (dotEnvKeys.has(key)) {
      continue;
    }
    const upper = key.toUpperCase();
    const allowed =
      ALLOWED_ENV_EXACT.has(upper) ||
      ALLOWED_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix));
    if (allowed) {
      env[key] = value;
    }
  }

  return {
    ...env,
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
  if (options.signal?.aborted) {
    return Promise.resolve({
      exitCode: null,
      signal: "SIGKILL",
      timedOut: false,
      cancelled: true,
      events: [],
      stderr: "Cancelled before start",
    });
  }

  const useStdin = typeof options.stdinText === "string";
  return new Promise((resolve, reject) => {
    const child = spawn(options.command, options.args, {
      cwd: options.cwd,
      env: buildSafeEnv(options.envOverrides),
      stdio: [useStdin ? "pipe" : "ignore", "pipe", "pipe"],
      shell: false,
      windowsHide: true,
      detached: process.platform !== "win32",
    });

    if (useStdin && child.stdin) {
      child.stdin.on("error", () => {
        // Ignore EPIPE if child exits early
      });
      child.stdin.end(options.stdinText, "utf8");
    }

    const parser = new JsonlStreamParser();
    const events: JsonlLineEvent[] = [];
    let stderr = "";
    let timedOut = false;
    let cancelled = false;
    let settled = false;

    const killChild = (): void => {
      terminateProcessTree(child.pid);
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
    };

    const onAbort = (): void => {
      if (!settled) {
        cancelled = true;
        killChild();
      }
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      if (!settled) {
        timedOut = true;
        killChild();
      }
    }, options.timeoutMs);

    const cleanup = (): void => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      for (const item of parser.push(chunk)) {
        events.push(item);
        options.onJsonlEvent?.(item);
      }
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < MAX_STDERR_CHARS) {
        stderr += chunk.toString("utf8");
      }
    });

    child.on("error", (err) => {
      if (!settled) {
        settled = true;
        cleanup();
        reject(err);
      }
    });

    child.on("close", (exitCode, signal) => {
      if (!settled) {
        settled = true;
        cleanup();
        for (const item of parser.flush()) {
          events.push(item);
          options.onJsonlEvent?.(item);
        }
        resolve({
          exitCode,
          signal,
          timedOut,
          cancelled,
          events,
          stderr: stderr.trim(),
        });
      }
    });
  });
}
