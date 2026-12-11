import assert from "node:assert/strict";
import { test } from "node:test";
import { validateRecord, readLedger, writeLedger } from "../src/storage.js";
import { addEntry } from "../src/add.js";
import { report } from "../src/report.js";
import { importLedger, exportLedger } from "../src/transfer.js";
import { formatCents } from "../src/amount.js";
import { filterLedger } from "../src/filter.js";
import { monthlyTotal } from "../src/summary.js";
import { duplicateCount } from "../src/audit.js";
import { csvCell } from "../src/csv-cell.js";
import { income, expense, files, cli } from "../checks/helpers.mjs";

test("mainline storage, JSON transfer, queries and CLI remain usable", async (context) => {
  const [file, backup] = await files(context);
  assert.deepEqual(await readLedger(file), []);
  await writeLedger(file, [income, expense]);
  await exportLedger(file, backup);
  await importLedger(file, backup);
  assert.equal((await readLedger(file)).length, 4);
  assert.deepEqual(await report(file), { totalCents: 3000, byCategory: { salary: 4000, food: -1000 } });
  assert.equal((await filterLedger(file, "2024-02", " FOOD ")).length, 2);
  assert.equal(await monthlyTotal(file, "2024-02", "food"), "-10.00");
  assert.equal(await duplicateCount(file), 2);
  await addEntry(file, ["2024-02-16", "food", "-25"]);
  assert.equal(cli(file, "report").status, 0);
  assert.equal(cli(file, "unknown").status, 1);
  assert.match(cli(file, "help").stdout, /export/);
  await assert.rejects(writeLedger(file, [{}]));
  assert.equal((await readLedger(file)).length, 5);
  assert.equal(formatCents(-5), "-0.05");
  assert.equal(csvCell('a,"b"'), '"a,""b"""');
});

test("mainline rejects bad record fields", () => {
  assert.equal(validateRecord(income), income);
  assert.throws(() => validateRecord({ ...income, cents: 0 }));
  assert.throws(() => validateRecord({ ...income, cents: 1.5 }));
  assert.throws(() => validateRecord({ ...income, date: "2023-02-29" }));
  assert.throws(() => validateRecord({ ...income, category: "" }));
});
