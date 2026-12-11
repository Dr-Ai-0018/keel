import { readFile, writeFile } from "node:fs/promises";

export function validateRecord(record) {
  if (!record || typeof record.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(record.date)
      || typeof record.category !== "string" || !record.category.trim()
      || !Number.isSafeInteger(record.cents) || record.cents === 0) throw new Error("Invalid record");
  const date = new Date(record.date);
  if (!Number.isFinite(date.valueOf()) || date.toISOString().slice(0, 10) !== record.date) throw new Error("Invalid date");
  return record;
}

function validate(records) {
  if (!Array.isArray(records)) throw new Error("Expected ledger array");
  return records.map(validateRecord);
}

export async function readLedger(file) {
  try {
    return validate(JSON.parse(await readFile(file, "utf8")));
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

export async function writeLedger(file, records) {
  const checked = validate(records);
  await writeFile(file, JSON.stringify(checked, null, 2) + "\n");
}
