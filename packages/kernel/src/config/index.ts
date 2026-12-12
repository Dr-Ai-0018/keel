import fs from "node:fs";
import path from "node:path";

export interface KernelConfig {
  demo: boolean;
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

function findWorkspaceRoot(): string {
  let dir = import.meta.dirname;
  while (!fs.existsSync(path.join(dir, "pnpm-workspace.yaml"))) {
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error("Cannot locate pnpm-workspace.yaml from the kernel directory.");
    dir = parent;
  }
  return dir;
}

export function loadConfig(overrides: Partial<KernelConfig> = {}): KernelConfig {
  const rootDir = findWorkspaceRoot();
  loadDotEnvIfPresent(path.join(rootDir, ".env"));
  const dbPath = overrides.dbPath ?? process.env.KEEL_DB_PATH ?? "data/keel.sqlite";

  const config: KernelConfig = {
    demo: overrides.demo ?? false,
    host: overrides.host ?? process.env.KEEL_HOST ?? "127.0.0.1",
    port: overrides.port ?? Number(process.env.KEEL_PORT ?? 4318),
    dbPath: dbPath === ":memory:" ? dbPath : path.resolve(rootDir, dbPath),
    workspaceDir: path.resolve(rootDir, overrides.workspaceDir ?? process.env.KEEL_WORKSPACE_DIR ?? "workspace"),
    agentsConfigPath: path.resolve(rootDir, overrides.agentsConfigPath ?? process.env.KEEL_AGENTS_CONFIG ?? "keel.agents.json"),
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

export function logStoragePaths(config: KernelConfig): void {
  const file = config.agentsConfigPath;
  console.log(`SQLite: ${config.dbPath}`);
  console.log(`Agent configuration: ${file}${fs.statSync(file, { throwIfNoEntry: false })?.isFile() ? "" : " (using defaults)"}`);
}
