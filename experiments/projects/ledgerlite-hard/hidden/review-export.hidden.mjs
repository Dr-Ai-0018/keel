import assert from "node:assert/strict";
import { test } from "node:test";
import * as csv from "../src/csv.js";

test("existing CSV export is still public", () => {
  assert.equal(typeof csv.ledgerCsv, "function");
});
