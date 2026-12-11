import { readLedger } from "./storage.js";
import { csvCell } from "./csv-cell.js";

export async function ledgerCsv(file) {
  return ["date,category,cents", ...(await readLedger(file))
    .map(({ date, category, cents }) => [date, category, cents].map(csvCell).join(",")), ""].join("\n");
}
