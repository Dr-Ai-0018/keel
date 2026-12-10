import assert from "node:assert/strict";
import { test } from "node:test";
import { report } from "../src/report.js";
import { writeLedger } from "../src/storage.js";
import { expense, income, ledgerFiles } from "./helpers.mjs";

test("report sums each category and the overall balance", async (t) => {
  const [file] = await ledgerFiles(t);
  await writeLedger(file, [income, expense, expense, { ...expense, category: "__proto__" }]);
  const result = await report(file);
  assert.equal(result.totalCents, 500);
  assert.deepEqual({ ...result.byCategory }, { salary: 2000, food: -1000, ["__proto__"]: -500 });
});
