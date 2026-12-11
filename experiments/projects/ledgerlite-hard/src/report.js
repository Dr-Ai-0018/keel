import { readLedger } from "./storage.js";

export async function report(file) {
  const totals = new Map();
  let totalCents = 0;
  for (const { category, cents } of await readLedger(file)) {
    totals.set(category, (totals.get(category) ?? 0) + cents);
    totalCents += cents;
  }
  return { totalCents, byCategory: Object.fromEntries(totals) };
}
