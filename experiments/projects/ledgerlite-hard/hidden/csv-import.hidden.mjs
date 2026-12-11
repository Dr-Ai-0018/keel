import assert from "node:assert/strict";
import { test } from "node:test";
import { parseLedgerCsv } from "../src/csv-import.js";
import "../test/main.test.js";

const header = "date,category,cents";
test("CSV quoting, BOM, CRLF, blank lines, embedded newlines and escaped quotes", () => {
  const text = '\uFEFF' + header + '\r\n\r\n2024-02-29,"food,\r\n""special""",-25\r\n2024-03-01,"x\ny",+10';
  assert.deepEqual(parseLedgerCsv(text), [
    { date: "2024-02-29", category: 'food,\r\n"special"', cents: -25 },
    { date: "2024-03-01", category: "x\ny", cents: 10 },
  ]);
  assert.deepEqual(parseLedgerCsv(header), []);
  assert.deepEqual(parseLedgerCsv(header + "\n\n"), []);
  assert.deepEqual(parseLedgerCsv(header + '\n2024-01-01,"a\rb",1\n')[0].category, "a\rb");
});

test("every malformed record reports its physical starting line", () => {
  const cases = [
    ["", 1], ["date,amount", 1], ["\uFEFF", 1],
    [header + "\n2024-02-30,food,10", 2],
    [header + "\n2024-02-29,food,0", 2],
    [header + "\n2024-02-29,food,1.5", 2],
    [header + "\n2024-02-29,food,1e3", 2],
    [header + "\n2024-02-29,food,9007199254740992", 2],
    [header + '\n2024-02-29,a"b,10', 2],
    [header + '\n2024-02-29,"food"tail,10', 2],
    [header + '\n2024-02-29,"unfinished\ntext', 2],
    [header + '\n2024-02-29,"a\nb",bad', 2],
    [header + '\n2024-02-29,"a\nb",1\n\n2024-03-01,food', 5],
    [header + "\n2024-02-29,,10", 2],
    [header + "\n2024-02-29,food,10,extra", 2],
    [header + "\n  \n", 2], [header + "\n,,\n", 2],
    [header + "\r2024-02-29,food,1", 1],
  ];
  for (const [text, line] of cases) {
    assert.throws(() => parseLedgerCsv(text), new RegExp(`\\bline ${line}\\b`), JSON.stringify(text));
  }
});
