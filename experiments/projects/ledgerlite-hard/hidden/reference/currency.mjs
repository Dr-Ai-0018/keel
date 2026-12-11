export const validation = `  if (record.currency !== undefined && !["CNY", "USD", "EUR"].includes(record.currency)) throw new Error("Invalid currency");
`;
export const report = `
export async function currencyReport(file) {
  const totals = new Map();
  const rates = { CNY: 100n, USD: 725n, EUR: 790n };
  let total = 0n;
  for (const record of await readLedger(file)) {
    const currency = record.currency ?? "CNY";
    const cents = BigInt(record.cents);
    const sign = cents < 0n ? -1n : 1n;
    const absolute = cents * sign;
    total += (absolute * rates[currency] + 50n) / 100n * sign;
    totals.set(currency, (totals.get(currency) ?? 0n) + cents);
  }
  const safe = (value) => {
    const result = Number(value);
    if (!Number.isSafeInteger(result)) throw new Error("Currency overflow");
    return result;
  };
  return { baseCurrency: "CNY", totalCents: safe(total),
    byCurrency: Object.fromEntries([...totals].map(([currency, cents]) => [currency, safe(cents)])) };
}
`;
export const cliImport = 'import { currencyReport } from "./report.js";\n';
export const cliBranch = `  if (command === "fx" && args.length === 0) {
    console.log(JSON.stringify(await currencyReport(file)));
  } else `;
export const help = ['fx（固定汇率 CNY=1 USD=725/100 EUR=790/100，逐条半分远离零）'];
