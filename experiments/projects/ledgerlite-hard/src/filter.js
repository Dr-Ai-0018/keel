import { readLedger } from "./storage.js";
import { monthBounds } from "./month.js";
import { normalizeCategory } from "./category.js";

export async function filterLedger(file, month, category) {
  const { start, end } = monthBounds(month);
  const wanted = normalizeCategory(category);
  return (await readLedger(file)).filter((record) =>
    record.date >= start && record.date <= end && normalizeCategory(record.category) === wanted);
}
