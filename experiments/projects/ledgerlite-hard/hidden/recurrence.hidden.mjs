import assert from "node:assert/strict";
import { test } from "node:test";
import { expandRecurrence } from "../src/recurrence.js";
import "../test/main.test.js";

test("monthly clamping never drifts and respects both endpoints", () => {
  assert.deepEqual(expandRecurrence({ frequency: "monthly", day: 31 }, "2023-12-31", "2024-04-30"),
    ["2023-12-31", "2024-01-31", "2024-02-29", "2024-03-31", "2024-04-30"]);
  for (const day of [29, 30, 31]) {
    assert.deepEqual(expandRecurrence({ frequency: "monthly", day }, "2023-02-01", "2023-02-28"), ["2023-02-28"]);
  }
  assert.deepEqual(expandRecurrence({ frequency: "monthly", day: 31 }, "2024-02-29", "2024-02-29"), ["2024-02-29"]);
  assert.deepEqual(expandRecurrence({ frequency: "monthly", day: 15 }, "2024-02-16", "2024-03-14"), []);
});

test("weekly Sunday, DST periods, leap centuries and low years", () => {
  const rule = Object.freeze({ frequency: "weekly", weekday: 0 });
  assert.deepEqual(expandRecurrence(rule, "2024-03-03", "2024-03-17"), ["2024-03-03", "2024-03-10", "2024-03-17"]);
  assert.deepEqual(expandRecurrence({ frequency: "yearly", month: 2, day: 29 }, "1899-01-01", "1901-12-31"),
    ["1899-02-28", "1900-02-28", "1901-02-28"]);
  assert.deepEqual(expandRecurrence({ frequency: "yearly", month: 2, day: 29 }, "1999-02-28", "2001-02-28"),
    ["1999-02-28", "2000-02-29", "2001-02-28"]);
  assert.deepEqual(expandRecurrence({ frequency: "yearly", month: 2, day: 29 }, "2100-02-01", "2100-03-01"), ["2100-02-28"]);
  assert.deepEqual(expandRecurrence({ frequency: "monthly", day: 31 }, "0001-02-01", "0001-03-31"), ["0001-02-28", "0001-03-31"]);
  assert.deepEqual(expandRecurrence({ frequency: "yearly", month: 12, day: 31 }, "9999-12-31", "9999-12-31"), ["9999-12-31"]);
});

test("invalid rules and intervals are rejected", () => {
  const monthly = { frequency: "monthly", day: 1 };
  for (const [start, end] of [["2024-02-30", "2024-03-01"], ["2024-03-01", "2024-02-01"],
    ["2024-2-01", "2024-03-01"], ["0000-01-01", "2024-03-01"]]) {
    assert.throws(() => expandRecurrence(monthly, start, end));
  }
  for (const rule of [null, {}, { frequency: "monthly", day: 0 }, { frequency: "monthly", day: 32 },
    { frequency: "monthly", day: "31" }, { frequency: "weekly", weekday: 7 },
    { frequency: "weekly", weekday: 1.5 }, { frequency: "yearly", month: 2, day: 30 },
    { frequency: "yearly", month: 0, day: 1 }]) {
    assert.throws(() => expandRecurrence(rule, "2024-01-01", "2024-12-31"));
  }
});
