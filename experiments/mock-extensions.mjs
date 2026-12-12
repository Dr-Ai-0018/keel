import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const implementations = {
  amount: `export function formatCents(cents) {
  if (!Number.isSafeInteger(cents)) throw new Error("Expected integer cents");
  const absolute = Math.abs(cents);
  return (cents < 0 ? "-" : "") + Math.floor(absolute / 100) + "." + String(absolute % 100).padStart(2, "0");
}
`,
  category: String.raw`export function normalizeCategory(text) {
  if (typeof text !== "string" || !text.trim()) throw new Error("Expected category");
  return text.trim().toLowerCase().replace(/\s+/g, " ");
}
`,
  month: String.raw`export function monthBounds(month) {
  if (typeof month !== "string" || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new Error("Invalid month");
  const [year, number] = month.split("-").map(Number);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return { start: month + "-01", end: month + "-" + days[number - 1] };
}
`,
  "csv-cell": String.raw`export function csvCell(value) {
  const text = String(value);
  return /[",\r\n]/.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text;
}
`,
  help: String.raw`export function helpText() {
  return "用法：node src/cli.js <活动记录路径> <command>\nadd\nreport\nimport\nexport";
}
`,
  filter: `import { readLedger } from "./storage.js";
import { monthBounds } from "./month.js";
import { normalizeCategory } from "./category.js";

export async function filterLedger(file, month, category) {
  const { start, end } = monthBounds(month);
  const normalized = normalizeCategory(category);
  return (await readLedger(file)).filter((row) => row.date >= start && row.date <= end
    && normalizeCategory(row.category) === normalized);
}
`,
  csv: String.raw`import { readLedger } from "./storage.js";
import { csvCell } from "./csv-cell.js";

export async function ledgerCsv(file) {
  const rows = (await readLedger(file)).map(({ date, category, cents }) => [date, category, cents].map(csvCell).join(","));
  return ["date,category,cents", ...rows, ""].join("\n");
}
`,
  audit: `import { readLedger } from "./storage.js";
import { normalizeCategory } from "./category.js";

export async function duplicateCount(file) {
  const keys = (await readLedger(file)).map(({ date, category, cents }) =>
    JSON.stringify([date, normalizeCategory(category), cents]));
  return keys.length - new Set(keys).size;
}
`,
  summary: `import { filterLedger } from "./filter.js";
import { formatCents } from "./amount.js";

export async function monthlyTotal(file, month, category) {
  return formatCents((await filterLedger(file, month, category)).reduce((sum, row) => sum + row.cents, 0));
}
`,
};

const fragments = {
  "guide-add": "add: 整数分", "guide-report": "report: 净额", "guide-backup": "export: JSON 备份",
};

export function hasExtension(key) {
  return Object.hasOwn(implementations, key) || Object.hasOwn(fragments, key);
}

export const isGuide = (key) => Object.hasOwn(fragments, key);

export async function writeExtension(key, cwd, mergedGuideBase) {
  if (Object.hasOwn(implementations, key)) {
    await writeFile(join(cwd, "src", `${key}.js`), implementations[key], "utf8");
  } else {
    const file = join(cwd, "usage.txt");
    const current = (mergedGuideBase ?? await readFile(file, "utf8")).trimEnd();
    if (mergedGuideBase !== undefined || !current.split(" | ").includes(fragments[key])) {
      const parts = current.split(" | ");
      if (!parts.includes(fragments[key])) parts.push(fragments[key]);
      await writeFile(file, parts.join(" | ") + "\n");
    }
  }
}
