import { filterLedger } from "./filter.js";
import { formatCents } from "./amount.js";

export async function monthlyTotal(file, month, category) {
  return formatCents((await filterLedger(file, month, category)).reduce((sum, record) => sum + record.cents, 0));
}
