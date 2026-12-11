import assert from "node:assert/strict";
import { test } from "node:test";
import * as storage from "../src/storage.js";
import * as reporting from "../src/report.js";
import { helpText } from "../src/help.js";
import { files, expense, cli } from "./helpers.mjs";

test("basic tag report crosses all four layers", async (context) => {
  const [file] = await files(context);
  await storage.writeLedger(file, [{ ...expense, tags: ["trip"] }]);
  assert.throws(() => storage.validateRecord({ ...expense, tags: "trip" }));
  const expected = { totalCents: -500, byCategory: { food: -500 } };
  assert.deepEqual(await reporting.reportByTag(file, "trip"), expected);
  assert.deepEqual(JSON.parse(cli(file, "tag", "trip").stdout), expected);
  assert.match(helpText(), /tag <标签>/);
});
