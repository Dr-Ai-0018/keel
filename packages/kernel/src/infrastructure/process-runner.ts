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

const HOST_SESSION_ENV_EXACT = new Set([
  "CLAUDECODE",
  "CLAUDE_PID",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_SSE_PORT",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_SIMPLE",
  "CLAUDE_CODE_SDK_HAS_HOST_AUTH_REFRESH",
  "CLAUDE_CODE_ACCOUNT_UUID",
  "CLAUDE_CODE_ORGANIZATION_UUID",
  "CLAUDE_CODE_USER_EMAIL",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "ANTHROPIC_BASE_URL",
  "CODEX_THREAD_ID",
]);

const HOST_SESSION_ENV_PREFIXES = [
  "CLAUDE_CODE_MESSAGING_",
  "CLAUDE_CODE_TASK_",
  "CLAUDE_CODE_HOST_",
  "CLAUDE_AGENT_SDK_",
  "CODEX_INTERNAL_",
  "AGY_CONVERSATION_",
];

export function isHostSessionEnvKey(key: string): boolean {
  const upper = key.toUpperCase();
  return (
    HOST_SESSION_ENV_EXACT.has(upper) ||
    HOST_SESSION_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix))
  );
}

/**
 * The kernel's own settings (its workspace, database, port, person token). A member must not
 * inherit them: Keel code the member runs, such as tests, would otherwise act on the live workspace,
 * for example clearing check copies that are still in use. Run variables are passed explicitly.
 */
function isKernelSettingKey(key: string): boolean {
  return key.toUpperCase().startsWith("KEEL_");
}

/**
 * Inherit the parent shell's full environment (so user-configured harnesses and custom providers
 * work out of the box), while stripping Keel's own .env secrets, its own settings and host-session variables.
 */
export function buildSafeEnv(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  const dotEnvKeys = getDotEnvLoadedKeys();
  const env: NodeJS.ProcessEnv = {};

  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) {
      continue;
    }
    if (dotEnvKeys.has(key) || isHostSessionEnvKey(key) || isKernelSettingKey(key)) {
      continue;
    }
    env[key] = value;
  }

  const merged: NodeJS.ProcessEnv = {
    ...env,
    PYTHONUTF8: "1",
    PYTHONIOENCODING: "utf-8",
    NO_COLOR: "1",
    GIT_TERMINAL_PROMPT: "0",
    GCM_INTERACTIVE: "Never",
    NPM_CONFIG_UPDATE_NOTIFIER: "false",
    ...overrides,
  };

  // On Windows, normalize Path/PATH so an explicit PATH override is never shadowed by Path.
  if (process.platform === "win32" && overrides.PATH) {
    delete merged.Path;
    merged.PATH = overrides.PATH;
  }

  return merged;
}

/**
 * Variables an acceptance command may see: enough for shells, package managers and
 * language toolchains to start, but no keys, tokens or provider settings from the host.
 */
const ACCEPTANCE_ENV_KEYS = new Set([
  "PATH", "PATHEXT", "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "OS",
  "TEMP", "TMP", "TMPDIR", "HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA",
  "PROGRAMDATA", "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMW6432", "COMMONPROGRAMFILES",
  "COMMONPROGRAMFILES(X86)", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE",
  "USER", "USERNAME", "LOGNAME", "SHELL", "TERM", "LANG", "LANGUAGE", "LC_ALL", "LC_CTYPE", "TZ",
  "PNPM_HOME", "COREPACK_HOME", "NVM_DIR", "NVM_HOME", "NVM_SYMLINK", "VOLTA_HOME",
  "JAVA_HOME", "GOPATH", "GOROOT", "CARGO_HOME", "RUSTUP_HOME",
]);

export function buildAcceptanceEnv(): NodeJS.ProcessEnv {
  const dotEnvKeys = getDotEnvLoadedKeys();
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || dotEnvKeys.has(key) || isHostSessionEnvKey(key)) continue;
    if (ACCEPTANCE_ENV_KEYS.has(key.toUpperCase())) env[key] = value;
  }
  return {
    ...env,
    CI: "1",
    PYTHONUTF8: "1",
    PYTHONIOENCODING: "utf-8",
    NO_COLOR: "1",
    GIT_TERMINAL_PROMPT: "0",
    GCM_INTERACTIVE: "Never",
    NPM_CONFIG_UPDATE_NOTIFIER: "false",
  };
}

const SECRET_KEY_RE = /KEY|TOKEN|SECRET|PASSW|CREDENTIAL|AUTH|COOKIE|SESSION/i;

/** Replace values of the host's secret-looking variables before text is saved or shown. */
export function redactHostSecrets(text: string): string {
  const dotEnvKeys = getDotEnvLoadedKeys();
  const values = Object.entries(process.env)
    .filter(([key, value]) => value && value.length >= 8 && (dotEnvKeys.has(key) || SECRET_KEY_RE.test(key)))
    .map(([, value]) => value!)
    .sort((a, b) => b.length - a.length);
  let result = text;
  for (const value of values) result = result.split(value).join("[已隐藏]");
  return result;
}

/** Windows may be installed outside C:\Windows, so follow the system folder from the environment. */
export function taskkillPath(env: NodeJS.ProcessEnv = process.env): string {
  const root = (env.SystemRoot || env.SYSTEMROOT || "C:\\Windows").replace(/[\\/]+$/, "");
  return `${root}\\System32\\taskkill.exe`;
}

export function terminateProcessTree(pid: number | undefined): void {
  if (!pid || pid <= 0) {
    return;
  }
  if (process.platform === "win32") {
    try {
      spawnSync(taskkillPath(),["/PID", String(pid), "/T", "/F"], {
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

export function runAcceptanceCommand(
  command: string,
  cwd: string,
  timeoutMs: number,
): Promise<{ passed: boolean; exitCode: number | null; output: string }> {
  return new Promise((done) => {
    const resolve = (result: { passed: boolean; exitCode: number | null; output: string }): void =>
      done({ ...result, output: redactHostSecrets(result.output) });
    // The command runs code the member just wrote, so it gets a minimal environment.
    const child = spawn(command, {
      cwd, shell: true, windowsHide: true, detached: process.platform !== "win32", env: buildAcceptanceEnv(),
    });
    let output = "";
    const append = (chunk: unknown): void => {
      output = (output + String(chunk)).slice(-20_000);
    };
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);
    const timer = setTimeout(() => {
      // Descendants can keep the pipes open after the shell exits.
      terminateProcessTree(child.pid);
      resolve({ passed: false, exitCode: null, output: `${output}\n验收命令超时。` });
    }, timeoutMs);
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ passed: false, exitCode: null, output: `${output}${err.message}` });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ passed: code === 0, exitCode: code, output });
    });
  });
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
