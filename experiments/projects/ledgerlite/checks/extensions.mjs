import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { ledgerFiles } from "./helpers.mjs";

async function populatedLedger(context) {
  const [file] = await ledgerFiles(context);
  await writeFile(file, JSON.stringify([
    { date: "2024-02-29", category: " Food ", cents: -450 },
    { date: "2024-03-01", category: "food", cents: 200 },
    { date: "2024-02-29", category: "food", cents: -450 },
    { date: "2024-02-01", category: 'Home,"rent"', cents: -500 },
  ]));
  return file;
}

const checks = {
  amount({ formatCents }) {
    assert.equal(formatCents(-5), "-0.05");
    assert.equal(formatCents(1234), "12.34");
    assert.equal(formatCents(0), "0.00");
    assert.throws(() => formatCents(1.5));
  },
  category({ normalizeCategory }) {
    assert.equal(normalizeCategory("  HOME\tFood \n"), "home food");
    assert.throws(() => normalizeCategory(" \t"));
    assert.throws(() => normalizeCategory(5));
  },
  month({ monthBounds }) {
    assert.deepEqual(monthBounds("2024-02"), { start: "2024-02-01", end: "2024-02-29" });
    assert.deepEqual(monthBounds("2023-02"), { start: "2023-02-01", end: "2023-02-28" });
    assert.throws(() => monthBounds("2024-13"));
  },
  "csv-cell"({ csvCell }) {
    assert.equal(csvCell('ab,"cd"\n'), '"ab,""cd""\n"');
    assert.equal(csvCell("carriage\rreturn"), '"carriage\rreturn"');
    assert.equal(csvCell(-5), "-5");
  },
  help({ helpText }) {
    const lines = helpText().trim().split(/\r?\n/);
    assert.match(lines[0], /账本路径|ledger[^\n]*(path|json)/i);
    for (const command of ["add", "report", "import", "export"]) {
      assert.ok(lines.slice(1).some((line) => new RegExp(`^\\s*${command}\\b`).test(line)));
    }
  },
  async filter({ filterLedger }, context) {
    const result = await filterLedger(await populatedLedger(context), "2024-02", " FOOD ");
    assert.deepEqual(result.map(({ category }) => category), [" Food ", "food"]);
  },
  async csv({ ledgerCsv }, context) {
    assert.equal(await ledgerCsv(await populatedLedger(context)), [
      "date,category,cents", "2024-02-29, Food ,-450", "2024-03-01,food,200", "2024-02-29,food,-450",
      '2024-02-01,"Home,""rent""",-500', "",
    ].join("\n"));
  },
  async audit({ duplicateCount }, context) {
    assert.equal(await duplicateCount(await populatedLedger(context)), 1);
  },
  async summary({ monthlyTotal }, context) {
    assert.equal(await monthlyTotal(await populatedLedger(context), "2024-02", "food"), "-9.00");
  },
};

export function checkExtension(key) {
  test(key, async (context) => checks[key](await import(`../src/${key}.js`), context));
}

export function checkGuide(expected) {
  test(expected, async () => {
    const line = (await readFile(new URL("../usage.txt", import.meta.url), "utf8")).trimEnd();
    assert.ok(!/[\r\n]/.test(line));
    const [title, ...fragments] = line.split(" | ");
    assert.equal(title, "LedgerLite 速查");
    assert.equal(fragments.filter((fragment) => fragment === expected).length, 1);
  });
}
