import { readLedger, validateRecord, writeLedger } from "./storage.js";

export async function addEntry(file, args) {
  if (args.length !== 3 || !/^[+-]?\d+$/.test(args[2])) throw new Error("Expected date category integer-cents");
  const [date, category, text] = args;
  const record = validateRecord({ date, category, cents: Number(text) });
  await writeLedger(file, [...await readLedger(file), record]);
  return record;
}
