import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { test } from "node:test";
import { readLedger, writeLedger } from "../src/storage.js";
import { income, expense, ledgerFiles } from "./helpers.mjs";

test("new ledger is empty and records round-trip", async (t) => {
  const [file] = await ledgerFiles(t);
  assert.deepEqual(await readLedger(file), []);
  await writeLedger(file, [income, expense]);
  assert.deepEqual(await readLedger(file), [income, expense]);
  await assert.rejects(() => writeLedger(file, [income, {}]));
  assert.deepEqual(await readLedger(file), [income, expense]);
  await writeFile(file, "{}");
  await assert.rejects(() => readLedger(file));
});
