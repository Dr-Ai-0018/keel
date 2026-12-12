import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { isMain } from "../common.mjs";

const topics = ["web-ux", "kernel-flow", "kernel-data", "security", "generality", "docs-claims"];

async function localFile(root, name) {
  const file = await realpath(path.resolve(root, name));
  const relative = path.relative(root, file);
  if (path.isAbsolute(relative) || relative.split(path.sep).some((part) => ["..", ".git", ".keel-exp"].includes(part))
    || !(await stat(file)).isFile()) throw new Error(`不是仓库内的文件：${name}`);
  return readFile(file, "utf8");
}

export async function checkReview(report, cwd = process.cwd()) {
  const root = await realpath(cwd);
  const summary = path.basename(report) === "summary.md";
  const source = (await localFile(root, report)).replaceAll("\r\n", "\n");
  const sections = new Map();
  for (const match of source.matchAll(/^## +([^\n]+)\n([\s\S]*?)(?=^## |(?![\s\S]))/gm)) {
    const name = match[1].trim();
    if (sections.has(name)) throw new Error(`小节重复：${name}`);
    sections.set(name, match[2].trim());
  }
  const required = ["结论", "问题清单", "做得好的地方"];
  if (summary) required.push("各报告之间的矛盾");
  for (const name of required) if (!sections.get(name)) throw new Error(`小节缺失或为空：## ${name}`);
  const issues = sections.get("问题清单").split("\n").map((line) => line.trim()).filter(Boolean);
  const minimum = summary ? 10 : 5;
  if (issues.length < minimum) throw new Error(`至少需要 ${minimum} 条问题`);
  let previous = 0;
  const counts = new Map();
  for (const [index, line] of issues.entries()) {
    const fields = line.split("|").map((field) => field.trim());
    const severity = /^(?:\d+\.\s*|-\s*)?(高|中|低)$/.exec(fields[0])?.[1];
    if (!severity || fields.length !== (summary ? 6 : 5) || fields.some((field) => !field)) {
      throw new Error(`第 ${index + 1} 条应为：高/中/低 | 文件:行号 | 现象 | 原因 | 改法${summary ? " | 来源报告" : ""}`);
    }
    const rank = "高中低".indexOf(severity);
    if (rank < previous) throw new Error("请按高、中、低排列问题");
    previous = rank;
    const location = /^`?([^:`]+):([1-9]\d*)`?$/.exec(fields[1]);
    if (!location || path.isAbsolute(location[1]) || location[1].split(/[\\/]/).includes("..")) {
      throw new Error(`请填写仓库相对路径和行号：${fields[1]}`);
    }
    const [, file, number] = location;
    if (!counts.has(file)) {
      const body = await localFile(root, file);
      counts.set(file, body ? body.split("\n").length - Number(body.endsWith("\n")) : 0);
    }
    if (Number(number) > counts.get(file)) throw new Error(`${fields[1]} 超过文件总行数 ${counts.get(file)}`);
    if (summary && fields[5].split("、").some((name) => !topics.includes(name.trim().replace(/\.md$/, "")))) {
      throw new Error(`第 ${index + 1} 条来源应填写主题名，多个来源用顿号分隔`);
    }
  }
  return issues.length;
}

if (isMain(import.meta.url)) {
  try {
    if (process.argv.length !== 3) throw new Error("用法：node experiments/trials/check-review.mjs <报告路径>");
    console.log(`格式和引用检查通过，共 ${await checkReview(process.argv[2])} 条问题。`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
