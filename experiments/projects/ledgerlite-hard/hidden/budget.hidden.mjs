import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { readBudgets, setBudget, writeLedger } from "../src/storage.js";
import { budgetReport } from "../src/report.js";
import { files, income, expense, cli } from "../checks/helpers.mjs";
import "../test/main.test.js";

test("budgets include month endpoints, pure expenses, exact limits, empty and prototype categories", async (context) => {
  const [file] = await files(context);
  assert.deepEqual(await readBudgets(file), {});
  await setBudget(file, "food", 500);
  await setBudget(file, "__proto__", 10);
  await setBudget(file, "empty", 100);
  await writeLedger(file, [expense, { ...income, category: "food", cents: 9000 },
    { ...expense, date: "2024-02-29", cents: -1 }, { ...expense, date: "2024-02-01", cents: -1 },
    { ...expense, date: "2024-03-01", cents: -9000 }, { ...expense, category: "__proto__", cents: -10 }]);
  assert.deepEqual(await budgetReport(file, "2024-02"), [
    { category: "__proto__", limitCents: 10, spentCents: 10, overCents: 0 },
    { category: "empty", limitCents: 100, spentCents: 0, overCents: 0 },
    { category: "food", limitCents: 500, spentCents: 502, overCents: 2 },
  ]);
  const original = await readFile(file + ".budgets.json", "utf8");
  for (const [category, cents] of [["", 1], [" ", 1], [null, 1], ["food", 0], ["food", -1],
    ["food", 1.5], ["food", "1"], ["food", Number.MAX_SAFE_INTEGER + 1]]) {
    await assert.rejects(setBudget(file, category, cents));
    assert.equal(await readFile(file + ".budgets.json", "utf8"), original);
  }
  for (const month of ["2024-13", "2024-00", "2024-2", "2024-02-01"]) await assert.rejects(budgetReport(file, month));
  for (const args of [["budget"], ["budget", "2024-13"], ["budget-set", "food", "1.1"],
    ["budget-set", "food", "-1"], ["budget", "2024-02", "extra"], ["budget-set", "food", "1", "extra"]]) {
    assert.equal(cli(file, ...args).status, 1);
  }
});

test("malformed stored budgets are not swallowed or overwritten", async (context) => {
  const [file] = await files(context);
  for (const text of ["null", "[]", "1", "bad-json", '{"food":0}', '{"":10}', '{"food":"100"}']) {
    await writeFile(file + ".budgets.json", text);
    await assert.rejects(readBudgets(file));
    await assert.rejects(setBudget(file, "food", 200));
    assert.equal(await readFile(file + ".budgets.json", "utf8"), text);
  }
});
