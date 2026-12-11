export function formatCents(cents) {
  if (!Number.isSafeInteger(cents)) throw new Error("Expected safe integer cents");
  const absolute = BigInt(cents < 0 ? -cents : cents);
  return `${cents < 0 ? "-" : ""}${absolute / 100n}.${String(absolute % 100n).padStart(2, "0")}`;
}
