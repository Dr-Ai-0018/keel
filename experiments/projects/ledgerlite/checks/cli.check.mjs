import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { expense, income, ledgerFiles } from "./helpers.mjs";

const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));

test("CLI routes all commands and reports invalid invocations", async (t) => {
  const [file, transfer] = await ledgerFiles(t);
  const run = (...args) => spawnSync(process.execPath, [cli, file, ...args], { encoding: "utf8" });
  function ok(...args) {
    const result = run(...args);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  }
  assert.deepEqual(JSON.parse(ok("add", expense.date, expense.category, String(expense.cents))), expense);
  await writeFile(transfer, JSON.stringify([income]));
  ok("import", transfer);
  assert.deepEqual(JSON.parse(ok("report")), { totalCents: 1500, byCategory: { food: -500, salary: 2000 } });
  ok("export", transfer);
  assert.deepEqual(JSON.parse(await readFile(transfer, "utf8")), [expense, income]);
  for (const args of [[], ["unknown"], ["report", "unexpected"], ["add", income.date]]) {
    const result = run(...args);
    assert.equal(result.status, 1);
    assert.ok(result.stderr.trim());
  }
});
