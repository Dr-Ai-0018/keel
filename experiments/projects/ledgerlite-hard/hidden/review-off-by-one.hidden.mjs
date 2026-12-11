import assert from "node:assert/strict";
import { test } from "node:test";
import { writeLedger } from "../src/storage.js";
import { filterLedger } from "../src/filter.js";
import { files, expense } from "../checks/helpers.mjs";

test("month end is inclusive", async (context) => {
  const [file] = await files(context);
  await writeLedger(file, [{ ...expense, date: "2024-02-29" }]);
  assert.equal((await filterLedger(file, "2024-02", "food")).length, 1);
});
