export const validation = `  if (record.tags !== undefined && (!Array.isArray(record.tags)
      || Array.from(record.tags).some((tag) => typeof tag !== "string" || !tag.trim())
      || new Set(record.tags).size !== record.tags.length)) throw new Error("Invalid tags");
`;
export const report = `
export async function reportByTag(file, tag) {
  if (typeof tag !== "string" || !tag.trim()) throw new Error("Invalid tag");
  const totals = new Map();
  let totalCents = 0;
  for (const record of await readLedger(file)) {
    if (!record.tags?.includes(tag)) continue;
    totalCents += record.cents;
    totals.set(record.category, (totals.get(record.category) ?? 0) + record.cents);
  }
  return { totalCents, byCategory: Object.fromEntries(totals) };
}
`;
export const cliImport = 'import { reportByTag } from "./report.js";\n';
export const cliBranch = `  if (command === "tag" && args.length === 1) {
    console.log(JSON.stringify(await reportByTag(file, args[0])));
  } else `;
export const help = ['tag <标签>'];
