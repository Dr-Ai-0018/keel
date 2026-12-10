import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const income = { date: "2026-02-28", category: "salary", cents: 2000 };
export const expense = { date: "2026-03-01", category: "food", cents: -500 };

export async function ledgerFiles(test) {
  const dir = await mkdtemp(join(tmpdir(), "ledgerlite-"));
  test.after(() => rm(dir, { recursive: true, force: true }));
  return [join(dir, "ledger.json"), join(dir, "transfer.json")];
}
