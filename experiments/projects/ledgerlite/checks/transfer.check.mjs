import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { exportLedger, importLedger } from "../src/transfer.js";
import { readLedger, writeLedger } from "../src/storage.js";
import { expense, income, ledgerFiles } from "./helpers.mjs";

test("valid import appends, invalid import preserves the ledger, and export copies it", async (t) => {
  const [file, transfer] = await ledgerFiles(t);
  await writeLedger(file, [income]);
  await assert.rejects(() => importLedger(file, transfer));
  await writeFile(transfer, "[{}]");
  await assert.rejects(() => importLedger(file, transfer));
  assert.deepEqual(await readLedger(file), [income]);
  await writeLedger(transfer, [expense]);
  await importLedger(file, transfer);
  await exportLedger(file, transfer);
  assert.deepEqual(JSON.parse(await readFile(transfer, "utf8")), [income, expense]);
});
