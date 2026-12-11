import assert from "node:assert/strict";
import { test } from "node:test";
import * as storage from "../src/storage.js";
import * as reporting from "../src/report.js";
import { helpText } from "../src/help.js";
import { files, expense, cli } from "./helpers.mjs";

test("basic budget crosses storage, reporting, CLI and help", async (context) => {
  const [file] = await files(context);
  await storage.writeLedger(file, [expense]);
  await storage.setBudget(file, "food", 400);
  const expected = [{ category: "food", limitCents: 400, spentCents: 500, overCents: 100 }];
  assert.deepEqual(await reporting.budgetReport(file, "2024-02"), expected);
  assert.equal(cli(file, "budget-set", "food", "400").status, 0);
  assert.deepEqual(JSON.parse(cli(file, "budget", "2024-02").stdout), expected);
  assert.match(helpText(), /budget-set/);
  assert.match(helpText(), /budget <月份>/);
});
