import assert from "node:assert/strict";
import { test } from "node:test";
import { formatCents } from "../src/amount.js";

test("large safe cents retain every digit", () => {
  assert.equal(formatCents(9007199254740990), "90071992547409.90");
  assert.equal(formatCents(-9007199254740990), "-90071992547409.90");
});
