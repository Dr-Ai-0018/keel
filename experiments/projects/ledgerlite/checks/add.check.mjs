import assert from "node:assert/strict";
import { test } from "node:test";
import { addEntry } from "../src/add.js";
import { readLedger } from "../src/storage.js";
import { expense, income, ledgerFiles } from "./helpers.mjs";

test("add appends a validated signed amount", async (t) => {
  const [file] = await ledgerFiles(t);
  for (const record of [expense, income]) {
    assert.deepEqual(await addEntry(file, [record.date, record.category, String(record.cents)]), record);
  }
  await assert.rejects(() => addEntry(file, [income.date, income.category, "2.5"]));
  await assert.rejects(() => addEntry(file, [income.date, income.category]));
  assert.deepEqual(await readLedger(file), [expense, income]);
});
