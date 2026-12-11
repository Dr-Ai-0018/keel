import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const income = { date: "2024-02-15", category: "salary", cents: 2000 };
export const expense = { date: "2024-02-15", category: "food", cents: -500 };

export async function files(context) {
  const root = path.resolve("temp/codex-hardpack");
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(path.join(root, "ledger-"));
  context.after(() => rm(dir, { recursive: true, force: true }));
  return [path.join(dir, "ledger.json"), path.join(dir, "backup.json")];
}

export function cli(file, ...args) {
  return spawnSync(process.execPath, [fileURLToPath(new URL("../src/cli.js", import.meta.url)), file, ...args],
    { encoding: "utf8", windowsHide: true });
}
