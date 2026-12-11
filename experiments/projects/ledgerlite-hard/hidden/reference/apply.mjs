import { copyFile, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

export async function applyReference(key, directory) {
  if (["csv-import", "split", "recurrence"].includes(key)) {
    await copyFile(new URL(`./${key}.js`, import.meta.url), path.join(directory, "src", `${key}.js`));
    return;
  }
  if (!["budget", "tags", "currency"].includes(key)) throw new Error("Unknown reference");
  const reference = await import(`./${key}.mjs`);
  const edit = async (file, transform) => {
    const target = path.join(directory, "src", file);
    const original = await readFile(target, "utf8");
    const changed = transform(original);
    if (original === changed) throw new Error("Reference did not change file");
    await writeFile(target, changed);
  };
  await edit("storage.js", (text) => text.replace("  return record;", `${reference.validation ?? ""}  return record;`) + (reference.storage ?? ""));
  await edit("report.js", (text) => (key === "budget" ? text.replace('{ readLedger }', '{ readLedger, readBudgets }') : text) + reference.report);
  await edit("cli.js", (text) => reference.cliImport + text.replace('if (command === "report"', reference.cliBranch.trimStart() + 'if (command === "report"'));
  await edit("help.js", (text) => text.replace("  return [", "  return [\n" + reference.help.map((line) => `    ${JSON.stringify(line)},`).join("\n")));
}
