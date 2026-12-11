import assert from "node:assert/strict";
import { test } from "node:test";
import { validateRecord, writeLedger } from "../src/storage.js";
import { currencyReport, report } from "../src/report.js";
import { files, expense, cli } from "../checks/helpers.mjs";
import "../test/main.test.js";

test("per-record rounding, half away from zero, default currency and original report", async (context) => {
  const [file] = await files(context);
  const record = Object.freeze({ ...expense, cents: 1 });
  assert.equal(validateRecord(record), record);
  assert.equal(Object.hasOwn(record, "currency"), false);
  await writeLedger(file, [record, { ...expense, cents: 1, currency: "USD" },
    { ...expense, cents: 1, currency: "USD" }, { ...expense, cents: -2, currency: "USD" },
    { ...expense, cents: 5, currency: "EUR" }, { ...expense, cents: -5, currency: "EUR" }]);
  assert.deepEqual(await currencyReport(file), { baseCurrency: "CNY", totalCents: 0, byCurrency: { CNY: 1, USD: 0, EUR: 0 } });
  assert.equal((await report(file)).totalCents, 1);
  await writeLedger(file, [{ ...expense, cents: 2, currency: "USD" }]);
  assert.equal((await currencyReport(file)).totalCents, 15);
  await writeLedger(file, [{ ...expense, cents: -2, currency: "USD" }]);
  assert.equal((await currencyReport(file)).totalCents, -15);
  await writeLedger(file, []);
  assert.deepEqual(await currencyReport(file), { baseCurrency: "CNY", totalCents: 0, byCurrency: {} });
  assert.equal(cli(file, "fx", "extra").status, 1);
  for (const currency of [null, "usd", "GBP", 1, "__proto__"]) assert.throws(() => validateRecord({ ...expense, currency }));
});

test("large integer products, cancellation, total and per-currency overflow", async (context) => {
  const [file] = await files(context);
  const max = Number.MAX_SAFE_INTEGER;
  await writeLedger(file, [{ ...expense, cents: max, currency: "USD" }, { ...expense, cents: -max, currency: "USD" }]);
  assert.deepEqual(await currencyReport(file), { baseCurrency: "CNY", totalCents: 0, byCurrency: { USD: 0 } });
  await writeLedger(file, [{ ...expense, cents: max, currency: "USD" }]);
  await assert.rejects(currencyReport(file));
  await writeLedger(file, [{ ...expense, cents: max }, { ...expense, cents: 1 }]);
  await assert.rejects(currencyReport(file));
  await writeLedger(file, [{ ...expense, cents: max }, { ...expense, cents: 1 },
    { ...expense, cents: -100, currency: "USD" }]);
  await assert.rejects(currencyReport(file));
});
