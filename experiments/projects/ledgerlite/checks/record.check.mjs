import assert from "node:assert/strict";
import { test } from "node:test";
import { validateRecord } from "../src/storage.js";
import { income, expense } from "./helpers.mjs";

test("accepts credit, debit and leap dates", () => {
  assert.equal(validateRecord(income), income);
  assert.equal(validateRecord(expense), expense);
  assert.doesNotThrow(() => validateRecord({ ...income, date: "2024-02-29" }));
});

test("rejects invalid dates, categories and amounts", () => {
  for (const invalid of [
    null, { ...income, date: "2026-02-29" }, { ...income, category: "" },
    { ...income, cents: 0 }, { ...income, cents: 1.5 }, { ...income, cents: "100" },
    { ...income, cents: Number.MAX_SAFE_INTEGER + 1 },
  ]) assert.throws(() => validateRecord(invalid));
});
