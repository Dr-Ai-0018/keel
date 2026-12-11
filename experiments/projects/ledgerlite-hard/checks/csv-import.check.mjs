import assert from "node:assert/strict";
import { test } from "node:test";
import { parseLedgerCsv } from "../src/csv-import.js";

test("basic CSV records", () => {
  assert.deepEqual(parseLedgerCsv("date,category,cents\n2024-02-15,food,-25\n"),
    [{ date: "2024-02-15", category: "food", cents: -25 }]);
});
