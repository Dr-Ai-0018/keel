import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { en } from "../src/lib/i18n/en.ts";
import { zh } from "../src/lib/i18n/zh.ts";

const errors = [];
const source = join(import.meta.dirname, "../src");
for (const file of globSync("**/*.{tsx,jsx}", { cwd: source })) {
  const code = readFileSync(join(source, file), "utf8");
  const tree = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  function visit(node) {
    if (file.replaceAll("\\", "/") === "keel/atlas/preview.tsx" && ts.isFunctionDeclaration(node)
      && ["makeMilestone", "presetThree", "presetTwelve"].includes(node.name?.text)) return;
    if ((ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node) || ts.isJsxText(node)) && /\p{Script=Han}/u.test(node.text)) {
      const { line, character } = tree.getLineAndCharacterOfPosition(node.getStart(tree));
      errors.push(file + ":" + (line + 1) + ":" + (character + 1) + " Move Chinese text into the language tables.");
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
}

const placeholders = (text) => (text.match(/\{\w+\}/g) ?? []).sort().join();
for (const key of new Set([...Object.keys(zh), ...Object.keys(en)])) {
  if (!zh[key] || !en[key] || placeholders(zh[key]) !== placeholders(en[key]) || /\p{Script=Han}/u.test(en[key])) {
    errors.push(key + ": missing translation, mismatched placeholders or Chinese text in English");
  }
}
if (errors.length) {
  console.error(errors.join("\n"));
  process.exitCode = 1;
}
