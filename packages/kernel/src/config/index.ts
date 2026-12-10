import fs from "node:fs";
import path from "node:path";

export interface KernelConfig {
  host: string;
  port: number;
  dbPath: string;
  workspaceDir: string;
  agentsConfigPath: string;
  defaultRunTimeoutMs: number;
  maxBodyBytes: number;
}

const dotEnvLoadedKeys = new Set<string>();

export function getDotEnvLoadedKeys(): ReadonlySet<string> {
  return dotEnvLoadedKeys;
}

function loadDotEnvIfPresent(envFilePath: string): void {
  if (!fs.existsSync(envFilePath) || !fs.statSync(envFilePath).isFile()) {
    return;
  }
  const content = fs.readFileSync(envFilePath, "utf8");
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) {
      continue;
    }
    const eqIndex = line.indexOf("=");
    if (eqIndex <= 0) {
      continue;
    }
    const key = line.slice(0, eqIndex).trim();
    let value = line.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (key && process.env[key] === undefined) {
      process.env[key] = value;
      dotEnvLoadedKeys.add(key);
    }
  }
}

export function loadConfig(overrides: Partial<KernelConfig> = {}): KernelConfig {
  const rootDir = process.cwd();
  loadDotEnvIfPresent(path.join(rootDir, ".env"));

  const config: KernelConfig = {
    host: overrides.host ?? process.env.KEEL_HOST ?? "127.0.0.1",
    port: overrides.port ?? Number(process.env.KEEL_PORT ?? 4318),
    dbPath: overrides.dbPath ?? process.env.KEEL_DB_PATH ?? path.join(rootDir, "data", "keel.sqlite"),
    workspaceDir: overrides.workspaceDir ?? process.env.KEEL_WORKSPACE_DIR ?? path.join(rootDir, "workspace"),
    agentsConfigPath:
      overrides.agentsConfigPath ?? process.env.KEEL_AGENTS_CONFIG ?? path.join(rootDir, "keel.agents.json"),
    defaultRunTimeoutMs: overrides.defaultRunTimeoutMs ?? Number(process.env.KEEL_RUN_TIMEOUT_MS ?? 10_800_000),
    maxBodyBytes: overrides.maxBodyBytes ?? Number(process.env.KEEL_MAX_BODY_BYTES ?? 1_048_576),
  };

  if (!Number.isInteger(config.port) || config.port < 0 || config.port > 65535) {
    throw new Error(`Invalid KEEL_PORT: ${config.port}`);
  }
  if (!Number.isFinite(config.defaultRunTimeoutMs) || config.defaultRunTimeoutMs < 500) {
    throw new Error(`Invalid KEEL_RUN_TIMEOUT_MS: ${config.defaultRunTimeoutMs}`);
  }
  if (!Number.isFinite(config.maxBodyBytes) || config.maxBodyBytes < 1024) {
    throw new Error(`Invalid KEEL_MAX_BODY_BYTES: ${config.maxBodyBytes}`);
  }

  return config;
}
