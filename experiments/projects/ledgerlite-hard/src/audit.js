import { readLedger } from "./storage.js";
import { normalizeCategory } from "./category.js";

export async function duplicateCount(file) {
  const seen = new Set();
  let duplicates = 0;
  for (const record of await readLedger(file)) {
    const key = JSON.stringify([record.date, normalizeCategory(record.category), record.cents]);
    if (seen.has(key)) duplicates++;
    seen.add(key);
  }
  return duplicates;
}
