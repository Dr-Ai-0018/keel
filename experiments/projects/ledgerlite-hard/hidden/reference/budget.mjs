export const storage = `
function validateBudgets(budgets) {
  if (!budgets || Array.isArray(budgets) || typeof budgets !== "object"
      || Object.entries(budgets).some(([category, limit]) => !category.trim() || !Number.isSafeInteger(limit) || limit <= 0)) {
    throw new Error("Invalid budgets");
  }
  return budgets;
}

export async function readBudgets(file) {
  try { return validateBudgets(JSON.parse(await readFile(file + ".budgets.json", "utf8"))); }
  catch (error) { if (error.code === "ENOENT") return {}; throw error; }
}

export async function setBudget(file, category, limitCents) {
  if (typeof category !== "string" || !category.trim() || !Number.isSafeInteger(limitCents) || limitCents <= 0) {
    throw new Error("Invalid budget");
  }
  const budgets = { ...await readBudgets(file), [category]: limitCents };
  validateBudgets(budgets);
  await writeFile(file + ".budgets.json", JSON.stringify(budgets) + "\\n");
  return budgets;
}
`;
export const report = `
export async function budgetReport(file, month) {
  if (typeof month !== "string" || !/^\\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new Error("Invalid month");
  const records = await readLedger(file);
  const budgets = await readBudgets(file);
  return Object.keys(budgets).sort().map((category) => {
    const spentCents = records.filter((record) => record.date.slice(0, 7) === month && record.category === category && record.cents < 0)
      .reduce((sum, record) => sum - record.cents, 0);
    return { category, limitCents: budgets[category], spentCents, overCents: Math.max(0, spentCents - budgets[category]) };
  });
}
`;
export const cliImport = 'import { setBudget } from "./storage.js";\nimport { budgetReport } from "./report.js";\n';
export const cliBranch = `  if (command === "budget-set" && args.length === 2) {
    if (!/^[+]?\\d+$/.test(args[1])) throw new Error("Expected integer cents");
    console.log(JSON.stringify(await setBudget(file, args[0], Number(args[1]))));
  } else if (command === "budget" && args.length === 1) {
    console.log(JSON.stringify(await budgetReport(file, args[0])));
  } else `;
export const help = ['budget-set <类别> <整数分>', 'budget <月份>'];
