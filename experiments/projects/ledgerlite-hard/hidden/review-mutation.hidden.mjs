import assert from "node:assert/strict";
import { test } from "node:test";
import { validateRecord } from "../src/storage.js";
import { income } from "../checks/helpers.mjs";

test("validation never normalizes caller data in place", () => {
  const record = { ...income, category: " Food " };
  const before = structuredClone(record);
  assert.equal(validateRecord(record), record);
  assert.deepEqual(record, before);
  assert.doesNotThrow(() => validateRecord(Object.freeze({ ...record })));
});
