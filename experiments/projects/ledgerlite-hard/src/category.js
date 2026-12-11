export function normalizeCategory(text) {
  if (typeof text !== "string" || !text.trim()) throw new Error("Expected category");
  return text.trim().replace(/\s+/g, " ").toLowerCase();
}
