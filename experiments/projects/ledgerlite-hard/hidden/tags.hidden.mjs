import assert from "node:assert/strict";
import { test } from "node:test";
import { validateRecord, readLedger, writeLedger } from "../src/storage.js";
import { reportByTag } from "../src/report.js";
import { files, expense, income, cli } from "../checks/helpers.mjs";
import "../test/main.test.js";

test("optional tags round-trip, exact membership and no caller mutation", async (context) => {
  const [file] = await files(context);
  const record = Object.freeze({ ...expense, category: "__proto__", tags: Object.freeze(["Trip", " trip "]) });
  assert.equal(validateRecord(record), record);
  await writeLedger(file, [record, { ...income, tags: ["trip"] }, { ...expense, tags: [] }, expense]);
  assert.deepEqual((await readLedger(file))[0], record);
  assert.deepEqual(await reportByTag(file, "Trip"), { totalCents: -500, byCategory: { ["__proto__"]: -500 } });
  assert.deepEqual(await reportByTag(file, "trip"), { totalCents: 2000, byCategory: { salary: 2000 } });
  assert.deepEqual(await reportByTag(file, " trip "), { totalCents: -500, byCategory: { ["__proto__"]: -500 } });
  assert.deepEqual(await reportByTag(file, "missing"), { totalCents: 0, byCategory: {} });
  for (const tag of ["", " ", null, [], 1]) await assert.rejects(reportByTag(file, tag));
  for (const args of [["tag"], ["tag", ""], ["tag", "trip", "extra"]]) assert.equal(cli(file, ...args).status, 1);
  for (const tags of [null, "trip", [""], [" "], [1], ["a", "a"], Array(2)]) {
    assert.throws(() => validateRecord({ ...expense, tags }));
  }
});
