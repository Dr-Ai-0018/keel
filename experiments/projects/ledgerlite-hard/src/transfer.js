import { access } from "node:fs/promises";
import { readLedger, writeLedger } from "./storage.js";

export async function importLedger(file, source) {
  await access(source);
  const imported = await readLedger(source);
  await writeLedger(file, [...await readLedger(file), ...imported]);
}

export async function exportLedger(file, target) {
  await writeLedger(target, await readLedger(file));
}
