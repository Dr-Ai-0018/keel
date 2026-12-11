function parseDate(text) {
  if (typeof text !== "string" || !/^(?!0000)\d{4}-\d{2}-\d{2}$/.test(text)) throw new Error("Invalid date");
  const value = new Date(`${text}T00:00:00Z`);
  if (!Number.isFinite(value.valueOf()) || value.toISOString().slice(0, 10) !== text) throw new Error("Invalid date");
  return value;
}

function monthEnd(year, month) {
  const value = new Date(0);
  value.setUTCFullYear(year, month, 0);
  return value.getUTCDate();
}

export function expandRecurrence(rule, start, end) {
  const cursor = parseDate(start);
  const last = parseDate(end);
  if (cursor > last || !rule || typeof rule !== "object") throw new Error("Invalid interval or rule");
  const integerIn = (value, min, max) => Number.isInteger(value) && value >= min && value <= max;
  if (rule.frequency === "monthly") {
    if (!integerIn(rule.day, 1, 31)) throw new Error("Invalid monthly day");
  } else if (rule.frequency === "weekly") {
    if (!integerIn(rule.weekday, 0, 6)) throw new Error("Invalid weekday");
  } else if (rule.frequency === "yearly") {
    if (!integerIn(rule.month, 1, 12) || !integerIn(rule.day, 1, monthEnd(2000, rule.month))) throw new Error("Invalid yearly day");
  } else throw new Error("Invalid frequency");
  const dates = [];
  while (cursor <= last) {
    const year = cursor.getUTCFullYear();
    const month = cursor.getUTCMonth() + 1;
    const day = cursor.getUTCDate();
    const matches = rule.frequency === "weekly" ? cursor.getUTCDay() === rule.weekday
      : day === Math.min(rule.day, monthEnd(year, month)) && (rule.frequency === "monthly" || month === rule.month);
    if (matches) dates.push(cursor.toISOString().slice(0, 10));
    cursor.setUTCDate(day + 1);
  }
  return dates;
}
