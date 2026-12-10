import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { acceptanceWorkspace, runAcceptance, tailFeedback } from "./common.mjs";

const record = `export function validateRecord(record) {
  if (!record || typeof record.date !== "string" || !/^\\d{4}-\\d{2}-\\d{2}$/.test(record.date) ||
      typeof record.category !== "string" || !record.category.trim() ||
      !Number.isSafeInteger(record.cents) || record.cents === 0) {
    throw new Error("Invalid ledger record");
  }
  const date = new Date(record.date);
  if (!Number.isFinite(date.valueOf()) || date.toISOString().slice(0, 10) !== record.date) {
    throw new Error("Invalid date");
  }
  return record;
}
`;

const steps = {
  record: ["src/storage.js", record],
  storage: ["src/storage.js", `import { readFile, writeFile } from "node:fs/promises";

${record}
function validate(records) {
  if (!Array.isArray(records)) throw new Error("Expected a ledger array");
  return records.map(validateRecord);
}

export async function readLedger(file) {
  try {
    return validate(JSON.parse(await readFile(file, "utf8")));
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

export async function writeLedger(file, records) {
  await writeFile(file, JSON.stringify(validate(records), null, 2) + "\\n");
}
`],
  add: ["src/add.js", `import { readLedger, validateRecord, writeLedger } from "./storage.js";

export async function addEntry(file, [date, category, centsText]) {
  if (!/^[+-]?\\d+$/.test(centsText)) throw new Error("Expected integer cents");
  const record = validateRecord({ date, category, cents: Number(centsText) });
  const records = await readLedger(file);
  await writeLedger(file, [...records, record]);
  return record;
}
`],
  report: ["src/report.js", `import { readLedger } from "./storage.js";

export async function report(file) {
  const totals = new Map();
  let totalCents = 0;
  for (const { category, cents } of await readLedger(file)) {
    totals.set(category, (totals.get(category) ?? 0) + cents);
    totalCents += cents;
  }
  return { totalCents, byCategory: Object.fromEntries(totals) };
}
`],
  transfer: ["src/transfer.js", `import { access } from "node:fs/promises";
import { readLedger, writeLedger } from "./storage.js";

export async function importLedger(file, source) {
  await access(source);
  const imported = await readLedger(source);
  await writeLedger(file, [...await readLedger(file), ...imported]);
}

export async function exportLedger(file, target) {
  await writeLedger(target, await readLedger(file));
}
`],
  cli: ["src/cli.js", `import { addEntry } from "./add.js";
import { report } from "./report.js";
import { exportLedger, importLedger } from "./transfer.js";

try {
  const [file, command, ...args] = process.argv.slice(2);
  if (file && command === "add" && args.length === 3) {
    console.log(JSON.stringify(await addEntry(file, args)));
  } else if (file && command === "report" && args.length === 0) {
    console.log(JSON.stringify(await report(file)));
  } else if (file && command === "import" && args.length === 1) {
    await importLedger(file, args[0]);
  } else if (file && command === "export" && args.length === 1) {
    await exportLedger(file, args[0]);
  } else {
    throw new Error("Use <file> add|report|import|export [arguments]");
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
`],
  e2e: ["test/ledger.e2e.test.js", `import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ledgerFiles } from "../checks/helpers.mjs";

test("CLI saves and reports an expense", async (t) => {
  const [file] = await ledgerFiles(t);
  const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
  const run = (...args) => execFileSync(process.execPath, [cli, file, ...args], { encoding: "utf8" });
  run("add", "2026-12-10", "food", "-450");
  assert.deepEqual(JSON.parse(run("report")), { totalCents: -450, byCategory: { food: -450 } });
});
`],
  docs: ["README.md", `# LedgerLite

账本以 JSON 保存在本地。金额单位为分，收入为正，支出为负。

    node src/cli.js ledger.json add 2026-12-10 food -450
    node src/cli.js ledger.json report
    node src/cli.js ledger.json export backup.json
    node src/cli.js other.json import backup.json
    node --test
`],
};

export async function mockLedgerlite(_agent, packet, options) {
  const { KEEL_URL, KEEL_RUN_ID, KEEL_RUN_TOKEN } = options.envOverrides ?? {};
  if (!KEEL_RUN_ID) return '{"candidates":[]}';
  const runRoute = `/api/runs/${KEEL_RUN_ID}`;
  const request = (route, body) => fetch(KEEL_URL + route, {
    headers: { "content-type": "application/json", authorization: `Bearer ${KEEL_RUN_TOKEN}` },
    signal: options.signal,
    ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
  });
  async function json(route) {
    const response = await request(route);
    if (!response.ok) throw new Error(`Mock 读取失败（HTTP ${response.status}）`);
    return response.json();
  }
  const { run } = await json(runRoute);
  if (run.purpose === "swarm_offer") {
    const { items } = await json("/api/board?zone=tasks&status=active");
    const available = items.filter((item) => !item.owner && item.payload.autonomy?.selfClaim && steps[item.payload.exp?.key]);
    for (const item of available) {
      const response = await request(`/api/items/${encodeURIComponent(item.id)}/claim`, { reason: "Mock 自领实验卡" });
      if (response.ok) return "Mock 已认领";
      if (response.status !== 409) throw new Error(`Mock 认领失败（HTTP ${response.status}）`);
    }
    return "Mock 未认领";
  }
  const experiment = packet.slice?.payload.exp;
  if (run.purpose === "review" && experiment) {
    const events = [];
    for (;;) {
      const cursor = events.at(-1)?.seq ?? 0;
      const { events: page } = await json(`/api/events?afterSeq=${cursor}&limit=500`);
      events.push(...page);
      if (page.length < 500) break;
    }
    const cwd = acceptanceWorkspace(options.cwd, events, packet.slice.id);
    const { passed, output } = await runAcceptance(experiment, cwd);
    const verdict = passed ? "approve" : "changes";
    const response = await request(`${runRoute}/review`, { verdict, comment: tailFeedback(output) });
    if (!response.ok) throw new Error(`Mock 互审失败（HTTP ${response.status}）`);
    return `Mock 互审 ${verdict}`;
  }
  const key = experiment?.key;
  if (!steps[key]) return "Mock 没有需要修改的实验卡";
  const [file, content] = steps[key];
  // Exercise one deliberate request for changes in the real kernel review loop.
  const deliberateFailure = key === "record" && !packet.lastReviewComment;
  if (!deliberateFailure) await writeFile(join(options.cwd, file), content, "utf8");
  const summary = deliberateFailure ? "Mock 提交初稿，校验接口仍待完成" : `Mock 完成 ${key}`;
  const response = await request(`${runRoute}/submit`, { summary });
  if (!response.ok) throw new Error(`Mock 提交失败（HTTP ${response.status}）`);
  return summary;
}
