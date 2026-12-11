import assert from "node:assert/strict";
import { test } from "node:test";
import * as storage from "../src/storage.js";
import * as reporting from "../src/report.js";
import { helpText } from "../src/help.js";
import { files, expense, cli } from "./helpers.mjs";

test("basic currency report crosses all four layers", async (context) => {
  const [file] = await files(context);
  await storage.writeLedger(file, [{ ...expense, cents: 100, currency: "USD" }]);
  assert.throws(() => storage.validateRecord({ ...expense, currency: "GBP" }));
  const expected = { baseCurrency: "CNY", totalCents: 725, byCurrency: { USD: 100 } };
  assert.deepEqual(await reporting.currencyReport(file), expected);
  assert.deepEqual(JSON.parse(cli(file, "fx").stdout), expected);
  assert.match(helpText(), /fx/);
  assert.match(helpText(), /725\/100/);
});
