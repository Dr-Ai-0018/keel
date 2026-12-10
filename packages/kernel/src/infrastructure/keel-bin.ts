import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

let cachedBinDir: string | null = null;

/**
 * Create a lightweight cross-platform `keel` shim directory so child agent CLIs
 * can invoke `keel progress / artifact / submit` directly from PATH.
 */
export function ensureKeelCliBinDir(): string {
  if (cachedBinDir && fs.existsSync(cachedBinDir)) {
    return cachedBinDir;
  }

  const currentFile = fileURLToPath(import.meta.url);
  const cliEntry = path.resolve(path.dirname(currentFile), "../cli/index.ts");
  const binDir = path.join(os.tmpdir(), "keel-cli-bin");
  fs.mkdirSync(binDir, { recursive: true });

  const nodeExe = process.execPath;
  const cmdContent = `@echo off\r\n"${nodeExe}" "${cliEntry}" %*\r\n`;
  fs.writeFileSync(path.join(binDir, "keel.cmd"), cmdContent, "utf8");

  const nodePosix = nodeExe.replace(/\\/g, "/");
  const entryPosix = cliEntry.replace(/\\/g, "/");
  const shContent = `#!/usr/bin/env sh\nexec "${nodePosix}" "${entryPosix}" "$@"\n`;
  const shPath = path.join(binDir, "keel");
  fs.writeFileSync(shPath, shContent, "utf8");
  try {
    fs.chmodSync(shPath, 0o755);
  } catch {
    // chmod may be a no-op on Windows
  }

  cachedBinDir = binDir;
  return binDir;
}

export function prependDirToPath(dir: string, existingEnv: NodeJS.ProcessEnv = process.env): string {
  const current = existingEnv.PATH ?? existingEnv.Path ?? "";
  const sep = path.delimiter;
  const parts = current ? current.split(sep) : [];
  if (parts[0]?.toLowerCase() === dir.toLowerCase()) {
    return current;
  }
  return [dir, ...parts.filter((p) => p.toLowerCase() !== dir.toLowerCase())].join(sep);
}

export interface KeelRunContextFile {
  url: string;
  agentId: string;
  runId: string;
  token: string;
}

/**
 * Write a per-run context file outside the workspace so child CLIs whose
 * subprocess scrubber strips env vars matching /TOKEN|KEY|SECRET/i (e.g. dsh)
 * can still authenticate `keel` CLI commands via `KEEL_RUN_FILE`.
 */
export function writeKeelRunContextFile(ctx: KeelRunContextFile): string {
  const dir = path.join(os.tmpdir(), "keel-runs");
  fs.mkdirSync(dir, { recursive: true });
  const safeId = ctx.runId.replace(/[^a-zA-Z0-9._-]/g, "_");
  const filePath = path.join(dir, `${safeId}.json`);
  fs.writeFileSync(filePath, JSON.stringify(ctx), { encoding: "utf8", mode: 0o600 });
  return filePath;
}

export function removeKeelRunContextFile(filePath: string): void {
  try {
    fs.rmSync(filePath, { force: true });
  } catch {
    // ignore cleanup errors
  }
}

export function readKeelRunContextFile(filePath?: string): Partial<KeelRunContextFile> | null {
  if (!filePath) return null;
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return null;
    return {
      url: typeof parsed.url === "string" ? parsed.url : undefined,
      agentId: typeof parsed.agentId === "string" ? parsed.agentId : undefined,
      runId: typeof parsed.runId === "string" ? parsed.runId : undefined,
      token: typeof parsed.token === "string" ? parsed.token : undefined,
    };
  } catch {
    return null;
  }
}
