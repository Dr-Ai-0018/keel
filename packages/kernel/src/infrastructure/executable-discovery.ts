import fs from "node:fs";
import path from "node:path";

export interface ResolvedLauncher {
  command: string;
  prefixArgs: string[];
  resolvedPath: string;
}

function isInsideDirectory(candidate: string, parentDir: string): boolean {
  const rel = path.relative(path.resolve(parentDir), path.resolve(candidate));
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function isCodexDesktopPath(filePath: string): boolean {
  const normalized = path.resolve(filePath).toLowerCase();
  const roots = [
    process.env.LOCALAPPDATA,
    process.env.APPDATA,
    process.env.PROGRAMFILES,
    process.env["PROGRAMFILES(X86)"],
  ].filter((v): v is string => Boolean(v));

  return roots.some((root) => {
    const desktopRoot = path.join(root, "OpenAI", "Codex").toLowerCase();
    return normalized === desktopRoot || normalized.startsWith(`${desktopRoot}${path.sep}`);
  });
}

function findOnPath(names: string[], excludeDir?: string): string[] {
  const pathEnv = process.env.PATH ?? "";
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  const found: string[] = [];

  for (const dir of dirs) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        if (excludeDir && isInsideDirectory(candidate, excludeDir)) {
          continue;
        }
        found.push(path.resolve(candidate));
      }
    }
  }
  return found;
}

export function discoverCodexLauncher(workspaceDir?: string, explicitCommand?: string): ResolvedLauncher {
  if (explicitCommand && path.isAbsolute(explicitCommand) && fs.existsSync(explicitCommand)) {
    const ext = path.extname(explicitCommand).toLowerCase();
    if (ext === ".js" || ext === ".mjs" || ext === ".cjs") {
      return { command: process.execPath, prefixArgs: [explicitCommand], resolvedPath: explicitCommand };
    }
    if (ext !== ".cmd" && ext !== ".ps1" && ext !== ".bat") {
      return { command: explicitCommand, prefixArgs: [], resolvedPath: explicitCommand };
    }
  }

  const names =
    process.platform === "win32"
      ? ["codex.exe", "codex.cmd", "codex.ps1", "codex"]
      : ["codex"];
  const candidates = findOnPath(names, workspaceDir).filter((p) => !isCodexDesktopPath(p));

  if (process.platform === "win32" && process.env.LOCALAPPDATA) {
    const standaloneCodex = path.join(process.env.LOCALAPPDATA, "Programs", "OpenAI", "Codex", "bin", "codex.exe");
    if (
      fs.existsSync(standaloneCodex) &&
      fs.statSync(standaloneCodex).isFile() &&
      (!workspaceDir || !isInsideDirectory(standaloneCodex, workspaceDir))
    ) {
      candidates.push(path.resolve(standaloneCodex));
    }
  }

  for (const candidate of candidates) {
    const ext = path.extname(candidate).toLowerCase();
    if (ext === ".cmd" || ext === ".ps1" || ext === ".bat") {
      const siblingJs = path.join(path.dirname(candidate), "node_modules", "@openai", "codex", "bin", "codex.js");
      if (fs.existsSync(siblingJs) && fs.statSync(siblingJs).isFile()) {
        return {
          command: process.execPath,
          prefixArgs: [siblingJs],
          resolvedPath: siblingJs,
        };
      }
      continue;
    }
    return { command: candidate, prefixArgs: [], resolvedPath: candidate };
  }

  throw new Error(
    "Unable to locate a valid Codex CLI executable outside Codex Desktop / workspace. Install @openai/codex globally.",
  );
}

export function discoverNativeExecutable(
  baseName: string,
  workspaceDir?: string,
  explicitCommand?: string,
): ResolvedLauncher {
  if (explicitCommand && path.isAbsolute(explicitCommand) && fs.existsSync(explicitCommand)) {
    const ext = path.extname(explicitCommand).toLowerCase();
    if (ext === ".cmd" || ext === ".ps1" || ext === ".bat") {
      throw new Error(`Refusing shell shim for ${baseName}: ${explicitCommand}`);
    }
    return { command: explicitCommand, prefixArgs: [], resolvedPath: explicitCommand };
  }

  const names = process.platform === "win32" ? [`${baseName}.exe`, baseName] : [baseName];
  const candidates = findOnPath(names, workspaceDir);
  for (const candidate of candidates) {
    const ext = path.extname(candidate).toLowerCase();
    if (ext === ".cmd" || ext === ".ps1" || ext === ".bat") {
      continue;
    }
    return { command: candidate, prefixArgs: [], resolvedPath: candidate };
  }

  throw new Error(`Unable to locate native executable for "${baseName}" on PATH.`);
}

export function discoverNpmJsLauncher(
  binName: string,
  relativeJsSegments: string[],
  workspaceDir?: string,
  explicitCommand?: string,
): ResolvedLauncher {
  if (explicitCommand && path.isAbsolute(explicitCommand) && fs.existsSync(explicitCommand)) {
    const ext = path.extname(explicitCommand).toLowerCase();
    if (ext === ".js" || ext === ".mjs" || ext === ".cjs") {
      return { command: process.execPath, prefixArgs: [explicitCommand], resolvedPath: explicitCommand };
    }
    if (ext !== ".cmd" && ext !== ".ps1" && ext !== ".bat") {
      return { command: explicitCommand, prefixArgs: [], resolvedPath: explicitCommand };
    }
  }

  const names =
    process.platform === "win32"
      ? [`${binName}.exe`, `${binName}.cmd`, `${binName}.ps1`, binName]
      : [binName];
  const candidates = findOnPath(names, workspaceDir);

  for (const candidate of candidates) {
    const ext = path.extname(candidate).toLowerCase();
    if (ext === ".cmd" || ext === ".ps1" || ext === ".bat") {
      const candidateDir = path.dirname(candidate);
      const siblingJs = path.join(candidateDir, ...relativeJsSegments);
      if (fs.existsSync(siblingJs) && fs.statSync(siblingJs).isFile()) {
        return { command: process.execPath, prefixArgs: [siblingJs], resolvedPath: siblingJs };
      }
      // Also support node_modules/.bin/<bin>.cmd -> ../<package>/...
      const parentJs = path.join(candidateDir, "..", ...relativeJsSegments.slice(1));
      if (relativeJsSegments[0] === "node_modules" && fs.existsSync(parentJs) && fs.statSync(parentJs).isFile()) {
        return { command: process.execPath, prefixArgs: [parentJs], resolvedPath: parentJs };
      }
      continue;
    }
    return { command: candidate, prefixArgs: [], resolvedPath: candidate };
  }

  throw new Error(`Unable to locate "${binName}" CLI executable or its npm JS entrypoint.`);
}
