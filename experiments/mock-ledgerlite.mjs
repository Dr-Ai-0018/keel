import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { acceptanceWorkspace, runAcceptance, tailFeedback } from "./common.mjs";
import { secretaryId } from "./members.mjs";
import { mergeConflictFeedback } from "./merge-conflicts.mjs";
import { hasExtension, isGuide, writeExtension } from "./mock-extensions.mjs";

const cli = fileURLToPath(new URL("../packages/kernel/src/cli/index.ts", import.meta.url));
const exec = promisify(execFile);

async function resolveGuideConflict(key, { cwd, signal }) {
  const git = (...args) => exec("git", args, { cwd, signal, windowsHide: true });
  try {
    await git("merge", "--no-edit", "main");
  } catch (error) {
    const { stdout } = await git("diff", "--name-only", "--diff-filter=U");
    if (stdout.trim() !== "usage.txt") throw error;
    const main = await git("show", "main:usage.txt");
    await writeExtension(key, cwd, main.stdout);
    await git("add", "--", "usage.txt");
    await git("commit", "--no-edit");
  }
}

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

活动记录以 JSON 保存在本地。金额单位为分，收入为正，支出为负。

    node src/cli.js ledger.json add 2026-12-10 food -450
    node src/cli.js ledger.json report
    node src/cli.js ledger.json export backup.json
    node src/cli.js other.json import backup.json
    node --test
`],
};

export async function mockLedgerlite(agent, packet, options) {
  const { KEEL_URL, KEEL_RUN_ID, KEEL_RUN_TOKEN } = options.envOverrides ?? {};
  const mockResult = (output) => ({
    output, sessionId: options.resumeSessionId ?? `mock_${agent.id}`,
    usage: { inputTokens: 800, outputTokens: 200, cachedInputTokens: 100, cacheCreationTokens: 50,
      ...(agent.id === "claude-member" ? { totalCostUsd: 0.0001 } : {}) },
  });
  if (agent.id === secretaryId && packet.prompt.includes("Allocate the open cards")) {
    // Mock secretary: each card to its first bidder with capacity; unbid cards wait for the next round.
    const line = (label) => JSON.parse(packet.prompt.split("\n").find((l) => l.startsWith(label)).slice(label.length));
    const open = line("Open cards: ");
    const bids = line("Bids: ");
    const left = new Map(line("Members: ").map((m) => [m.agentId, m.remainingCapacity === "unlimited" ? 99 : m.remainingCapacity]));
    const assignments = [];
    for (const card of open) {
      const bid = bids.find((b) => b.itemId === card.itemId && left.get(b.agentId) > 0);
      if (!bid) continue;
      left.set(bid.agentId, left.get(bid.agentId) - 1);
      assignments.push({ itemId: card.itemId, agentId: bid.agentId, reason: "Mock 调度助手：给第一个报名者" });
    }
    return mockResult(JSON.stringify({ assignments }));
  }
  if (agent.id === secretaryId) {
    const members = JSON.parse(packet.prompt.split("\n").at(-1).slice("Members: ".length));
    const title = /^Task \[[^\]]+\]: (.+)$/m.exec(packet.prompt)?.[1] ?? "";
    const index = [...title].reduce((sum, char) => sum + char.codePointAt(0), 0);
    return mockResult(JSON.stringify({ candidates: [{ agentId: members[index % members.length].agentId, score: 0.9 }] }));
  }
  if (!KEEL_RUN_ID) return "Mock 没有运行上下文";
  const runRoute = `/api/runs/${KEEL_RUN_ID}`;
  const keel = (...args) => exec(process.execPath, [cli, ...args], {
    cwd: options.cwd, env: { ...process.env, ...options.envOverrides }, signal: options.signal, windowsHide: true,
  });
  const request = (route) => fetch(KEEL_URL + route, {
    headers: { authorization: `Bearer ${KEEL_RUN_TOKEN}` },
    signal: options.signal,
  });
  async function json(route) {
    const response = await request(route);
    if (!response.ok) throw new Error(`Mock 读取失败（HTTP ${response.status}）`);
    return response.json();
  }
  const { run } = await json(runRoute);
  if (packet.slice?.payload.expSmoke) {
    await writeFile(join(options.cwd, `hello-${agent.id}.md`), `我是 ${agent.id}。\n`);
    const fallback = '```keel-result\n{"submit":"已写自我介绍"}\n```';
    if (agent.id !== "agy-member") await keel("submit", "已写自我介绍");
    return {
      output: agent.id === "agy-member" || agent.id === "codex-member" ? fallback : "已写自我介绍",
      usage: { inputTokens: 10, outputTokens: 5, totalCostUsd: 0.01 },
    };
  }
  if (run.purpose === "swarm_bid") {
    if (process.argv.includes("--mock-decline-offers")) return mockResult("Mock 按场景不报名");
    const { items } = await json("/api/board?zone=tasks&status=active");
    const byId = new Map(items.map((item) => [item.id, item]));
    const eligible = [...packet.prompt.matchAll(/^\s*- \[([^\]]+)\]/gm)]
      .map((match) => byId.get(match[1]))
      .filter((item) => item && !item.owner && item.payload.autonomy?.selfClaim
        && (Object.hasOwn(steps, item.payload.exp?.key) || hasExtension(item.payload.exp?.key)));
    if (!eligible.length) return mockResult("Mock 本轮不报名");
    // Spread bids across members so one window can fill several cards.
    const offset = [...agent.id].reduce((sum, char) => sum + char.codePointAt(0), 0) % eligible.length;
    const pick = eligible[offset];
    try {
      await keel("bid", pick.id, `Mock 报名：${agent.id} 想做 ${pick.payload.exp?.key}`);
    } catch (error) {
      const code = /"code":"([A-Z_]+)"/.exec(error.stderr ?? "")?.[1];
      if (!["ITEM_NOT_OPEN", "BID_LIMIT"].includes(code)) throw new Error(`Mock 报名失败（${code ?? "CLI"}）`);
    }
    return mockResult("Mock 已报名");
  }
  if (run.purpose === "swarm_offer") {
    if (process.argv.includes("--mock-decline-offers")) return mockResult("Mock 按场景明确不领");
    const { items } = await json("/api/board?zone=tasks&status=active");
    const byId = new Map(items.map((item) => [item.id, item]));
    for (const match of packet.prompt.matchAll(/^\s*- \[([^\]]+)\]/gm)) {
      const item = byId.get(match[1]);
      const key = item?.payload.exp?.key;
      if (!item || item.owner || !item.payload.autonomy?.selfClaim || !(Object.hasOwn(steps, key) || hasExtension(key))) continue;
      try {
        await keel("claim", item.id, "Mock 主动认领实验卡");
        return mockResult("Mock 已认领");
      } catch (error) {
        const code = /"code":"([A-Z_]+)"/.exec(error.stderr ?? "")?.[1];
        if (!["SLICE_ALREADY_OWNED", "ITEM_NOT_ACTIVE", "SELF_CLAIM_DISABLED"].includes(code)) {
          throw new Error(`Mock 认领失败（${code ?? "CLI"}）`);
        }
      }
    }
    return mockResult("Mock 未认领");
  }
  const experiment = packet.slice?.payload.exp;
  if (run.purpose === "review" && experiment) {
    // The kernel runs reviews in a throwaway snapshot of the card's branch; check there directly.
    const inScratch = /[\\/]_scratch[\\/]/.test(options.cwd);
    const events = [];
    for (; !inScratch;) {
      const cursor = events.at(-1)?.seq ?? 0;
      const { events: page } = await json(`/api/events?afterSeq=${cursor}&limit=100`);
      events.push(...page);
      if (page.length === 0) break;
    }
    const cwd = inScratch ? options.cwd : acceptanceWorkspace(options.cwd, events, packet.slice.id);
    const { passed, output } = await runAcceptance(experiment, cwd);
    const verdict = passed ? "approve" : "changes";
    await keel("review", verdict, tailFeedback(output) || "Mock 验收无输出");
    return mockResult(`Mock 交叉审核 ${verdict}`);
  }
  const key = experiment?.key;
  if (!Object.hasOwn(steps, key) && !hasExtension(key)) return "Mock 没有需要修改的实验卡";
  const omitSubmission = process.argv.includes(`--mock-no-submit=${agent.id}`);
  const deliberateFailure = key === "record" && !packet.lastReviewComment && !omitSubmission;
  if (!deliberateFailure) {
    if (hasExtension(key)) {
      const isConflictRetry =
        packet.prompt.startsWith(mergeConflictFeedback) || /合并冲突|merge conflict/i.test(packet.prompt);
      if (isGuide(key) && isConflictRetry && process.argv.includes("--mock-block-conflicts")
          && !packet.prompt.startsWith(mergeConflictFeedback)) {
        await keel("block", "Mock 无法自行裁决合并冲突，请按配置的退路处理。");
        return mockResult("Mock 按场景阻塞合并冲突");
      }
      if (isGuide(key) && isConflictRetry) await resolveGuideConflict(key, options);
      await writeExtension(key, options.cwd);
    }
    else {
      const [file, content] = steps[key];
      await writeFile(join(options.cwd, file), content, "utf8");
    }
  }
  const summary = deliberateFailure ? "Mock 提交初稿，校验接口仍待完成" : `Mock 完成 ${key}`;
  if (omitSubmission) return mockResult(`Mock 完成 ${key}，按场景跳过提交`);
  await keel("submit", summary);
  return mockResult(summary);
}
