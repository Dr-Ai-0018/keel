import assert from "node:assert/strict";
import { test } from "node:test";
import { splitCents } from "../src/split.js";

test("basic equal split", () => {
  assert.deepEqual(splitCents(10, 3), [4, 3, 3]);
  assert.deepEqual(splitCents(12, [1, 2, 1]), [3, 6, 3]);
});
