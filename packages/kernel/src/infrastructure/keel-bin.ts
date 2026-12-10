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
