import assert from "node:assert/strict";
import { test } from "node:test";
import { expandRecurrence } from "../src/recurrence.js";

test("basic monthly recurrence", () => {
  assert.deepEqual(expandRecurrence({ frequency: "monthly", day: 15 }, "2024-01-01", "2024-03-20"),
    ["2024-01-15", "2024-02-15", "2024-03-15"]);
});
