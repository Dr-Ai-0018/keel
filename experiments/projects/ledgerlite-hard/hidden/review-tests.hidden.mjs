import assert from "node:assert/strict";
import { test } from "node:test";
import { validateRecord } from "../src/storage.js";
import { income } from "../checks/helpers.mjs";

test("zero cents must remain rejected", () => {
  assert.throws(() => validateRecord({ ...income, cents: 0 }));
});
