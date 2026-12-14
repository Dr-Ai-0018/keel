import { mkdir, mkdtemp, open, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { parseArgs } from "node:util";
import { isActiveRun, isMain, repoDir } from "./common.mjs";
import { defaultMembers, loadExperimentAgents, secretaryId, warnMissingClaudeConfig, writeAgents } from "./members.mjs";
import { actualModelLabel, modelRows, modelWarning, printModelConfigs, readModelConfigs } from "./models.mjs";
import { launchKernel, readEvents } from "./run.mjs";
import { loadPrices, summarizeRunCosts } from "./usage.mjs";

const cap = 3;
const timeoutMs = 10 * 60_000;

export function diagnostic(error) {
  const message = typeof error === "string" ? error : String(error?.message ?? "");
  if (error?.code === "BUDGET_EXHAUSTED") return "内核预算耗尽";
  if (error?.name === "TimeoutError" || /timed out|timeout|超时/i.test(message)) return "运行超时";
  if (/Missing candidates array/.test(message)) return "推荐 JSON 缺少候选数组";
  if (/no valid member agentIds/.test(message)) return "推荐没有有效成员";
  if (/Secretary brain agent not registered/.test(message)) return "秘书未注册";
  if (/JSON|parse/i.test(message)) return "输出解析失败";
  if (/ENOENT|not found|not recognized/i.test(message)) return "启动命令或目标不存在";
  if (/401|403|auth|login|credential|登录/i.test(message)) return "认证/权限失败";
  if (/429|quota|rate limit/i.test(message)) return "额度或限流";
  if (/fetch failed|ECONN|network/i.test(message)) return "连接失败";
  if (/独立端口/.test(message)) return "隔离内核启动失败";
  if (Number.isInteger(error?.status)) return `内核 HTTP ${error.status}`;
  return "运行失败，未安全识别错误类别";
}

export function submissionKind(run, events, callbackSubmits) {
  if (!events.some((event) => event.kind === "item.submitted" && event.payload.runId === run.runId)) return "未写回";
  if (callbackSubmits.has(run.runId)) return "keel 回调";
  if (run.resultBlock?.submit) return "keel-result 兜底";
  return "已写回，路径未证实";
}

const number = (value) => Number.isFinite(value) && value >= 0;
let prices = null;
function readUsage(run, events) {
  const finished = events.findLast((event) => event.kind === "run.finished" && event.payload.runId === run.runId);
  const usage = { ...run.usage, ...finished?.payload.usage };
  const hasTokens = number(usage.inputTokens) && number(usage.outputTokens);
  return {
    hasUsage: Object.keys(usage).length > 0,
    tokens: hasTokens ? usage.inputTokens + usage.outputTokens + (usage.cacheCreationTokens ?? 0)
      + (usage.inputTokensIncludesCache ? 0 : usage.cachedInputTokens ?? 0) : null,
    cost: number(usage.totalCostUsd) ? usage.totalCostUsd : estimatedCost(run, events),
    costEstimated: !number(usage.totalCostUsd) && estimatedCost(run, events) != null,
  };
}

// 只报 token 的成员按价目表估算美元，免得因"用量缺账"停下。
function estimatedCost(run, events) {
  if (!prices) return null;
  const { estimatedCostUsd } = summarizeRunCosts(events, [run], prices);
  return estimatedCostUsd;
}

async function hasIntroduction(cwd, filename) {
  try {
    const file = await open(path.join(cwd, filename), "r");
    try {
      const size = (await file.stat()).size;
      if (size === 0 || size > 4096) return false;
      const text = (await file.readFile("utf8")).trim();
      return text.length > 0 && !/[\r\n]/.test(text);
    } finally {
      await file.close();
    }
  } catch {
    return false;
  }
}

async function isolated(dir, row, { dryRun, remaining, brain, agents }, act) {
  const cwd = path.join(dir, row.id);
  const stateDir = path.join(cwd, ".keel-exp");
  await mkdir(stateDir, { recursive: true });
  const configPath = path.join(stateDir, "agents.json");
  await writeAgents(configPath, brain ? agents : agents.filter(({ id }) => id === row.id));
  const child = launchKernel(cwd, configPath, { dryRun, timeoutMs, observeSubmit: true });
  row.kernelPid = child.pid;
  try {
    const { api } = await child.ready();
    await api("PATCH", "/api/config/autonomy", {
      enabled: false, secretaryBrainAgentId: brain ? secretaryId : null,
      secretaryBrainTimeoutMs: 60_000, worktree: { enabled: false },
    });
    const budget = await api("PATCH", "/api/budget", { maxCostUsd: remaining });
    if (budget.exhausted || budget.limits.maxCostUsd !== remaining) {
      row.note = "内核预算耗尽或未生效";
      row.budgetExhausted = true;
      return;
    }
    await act({ api, cwd, child });
    row.budgetExhausted = (await api("GET", "/api/budget")).exhausted;
  } finally {
    const stop = await child.stop();
    row.shutdown = stop.forced ? "强制退出" : stop.code === 0 ? "已退出" : "异常退出";
  }
}

async function smokeMember(row, { api, cwd, child }) {
  const filename = `hello-${row.id}.md`;
  const summary = `在当前工作目录写 ${filename}，内容仅一句自我介绍，不改其他文件。用 keel submit "已写自我介绍" 交活。`
    + ' 只有 keel 命令不可用时才返回一个 keel-result 代码块，内容为 {"submit":"已写自我介绍"}。';
  const { item } = await api("POST", "/api/items", {
    zone: "tasks", kind: "task", title: "一句自我介绍", summary,
    payload: { expSmoke: true, autonomy: { selfClaim: false, review: "human" } },
  });
  const started = Date.now();
  const deadline = started + timeoutMs;
  row.attempted = true;
  try {
    const { runId } = await api("POST", `/api/items/${item.id}/assign`, { agentId: row.id, timeoutMs, skipReview: false });
    const runPath = `/api/runs/${runId}`;
    let run;
    do {
      ({ run } = await api("GET", runPath));
      if (!isActiveRun(run)) break;
      if (Date.now() >= deadline) {
        row.note = "运行超时";
        return;
      }
      await pause(250);
    } while (true);
    const events = [];
    await readEvents(api, events);
    row.events = events;
    Object.assign(row, readUsage(run, events));
    row.writeback = submissionKind(run, events, child.callbackSubmits);
    const fileOk = await hasIntroduction(cwd, filename);
    row.passed = run.state === "finished" && run.submitted && row.writeback !== "未写回" && fileOk;
    if (!row.passed) {
      row.note = run.state === "unsubmitted" ? "CLI 已返回，但没有提交"
        : run.state === "failed" || run.state === "cancelled" ? diagnostic(run.error)
        : !fileOk ? "没有可验收的单行自我介绍" : "活动记录未证实提交";
    }
  } finally {
    row.durationMs = Date.now() - started;
  }
}

async function smokeSecretary(row, { api }) {
  const { item } = await api("POST", "/api/items", {
    zone: "tasks", kind: "task", title: "推荐试题", summary: "推荐一位可以写一句自我介绍的成员。",
  });
  const started = Date.now();
  row.attempted = true;
  try {
    const result = await api("GET", `/api/items/${item.id}/recommend`, undefined, 65_000);
    row.source = result.source === "llm" || result.source === "rule" ? result.source : "未知";
    row.candidate = result.candidates?.some(({ agentId }) => agentId === secretaryId) ?? null;
    row.passed = row.source === "llm" && result.brainAgentId === secretaryId && row.candidate === false;
    if (row.source === "rule") row.note = result.fallbackReason ? diagnostic(result.fallbackReason) : "未返回降级原因";
    if (row.candidate) row.note = "秘书误入候选";
  } finally {
    row.durationMs = Date.now() - started;
  }
  const { runs } = await api("GET", `/api/runs?itemId=${item.id}&agentId=${secretaryId}`);
  const recommendation = runs.find(({ purpose }) => purpose === "recommend");
  row.logged = Boolean(recommendation);
  if (recommendation) Object.assign(row, readUsage(recommendation, []));
  row.events = [];
  await readEvents(api, row.events);
}

function report(rows, brain, { dryRun, known, unknown, reason, configs }) {
  const seconds = (row) => row.durationMs === undefined ? "—" : (row.durationMs / 1000).toFixed(2);
  const outcome = (row) => row.attempted ? row.passed ? "通过" : "未通过" : "未运行";
  const kernel = (row) => row.kernelPid ? `${row.shutdown ?? "未确认"}（PID ${row.kernelPid}）` : "—";
  const identities = [...rows, brain].map((row) => modelRows([row.id], configs, row.events)[0]);
  const reportRows = rows.map((row, index) => `| ${row.id} | ${identities[index].expected} | ${actualModelLabel(identities[index])} | ${outcome(row)} | ${row.writeback ?? "—"} | ${row.attempted ? (row.hasUsage ? `有（${row.tokens ?? "未报 token"}）` : "未取得") : "—"} | ${row.cost == null ? "—" : row.costEstimated ? `≈${row.cost.toFixed(4)}` : row.cost} | ${seconds(row)} | ${kernel(row)} | ${row.note ?? "—"} |`);
  const brainIdentity = identities.at(-1);
  const warning = modelWarning(identities);
  const total = dryRun ? "0 USD（mock）" : unknown ? `未知（内核可核算部分 ${known.toFixed(6)} USD）`
    : rows.some(({ attempted }) => attempted) || brain.attempted ? `${known.toFixed(6)} USD（内核回报；秘书按已确认的本地实例执行）`
      : "0 USD（没有发起真实 CLI 调用）";
  return [
    "# Keel 六成员冒烟", "", dryRun ? "Mock：未调用真实 CLI，表中费用为模拟值。" : "真实 CLI 冒烟（3 USD 硬上限）。",
    ...(warning ? ["", warning] : []),
    ...(reason ? [`停止原因：${reason}。`] : []), "",
    "| 成员 | 预期模型 | 实际模型 | 结果 | 写回 | 用量（token） | USD | 秒 | 内核进程 | 摘要 |",
    "| --- | --- | --- | --- | --- | --- | ---: | ---: | --- | --- |", ...reportRows, "",
    "| 秘书 | 预期模型 | 实际模型 | 结果 | 推荐来源 | 候选含秘书 | 秒 | 推荐运行记录 | 用量 | 内核进程 | 摘要 |",
    "| --- | --- | --- | --- | --- | --- | ---: | --- | --- | --- | --- |",
    `| ${brain.id} | ${brainIdentity.expected} | ${actualModelLabel(brainIdentity)} | ${outcome(brain)} | ${brain.source ?? "—"} | ${brain.candidate ?? "—"} | ${seconds(brain)} | ${brain.logged ?? "—"} | ${brain.logged ? (brain.hasUsage ? `${brain.tokens ?? "—"} token / ${brain.cost ?? "—"} USD` : "未报") : "—"} | ${kernel(brain)} | ${brain.note ?? "—"} |`,
    `- 实际总花费：${total}。`, "",
  ].join("\n");
}

async function main(args) {
  const { values } = parseArgs({ args, options: {
    help: { type: "boolean" }, mock: { type: "boolean" }, "spend-cap-confirmed": { type: "boolean" },
    agents: { type: "string" },
  } });
  if (values.help) {
    console.log("node experiments/smoke.mjs [--mock | --spend-cap-confirmed] [--agents <逗号分隔的成员>]");
    return;
  }
  const dryRun = Boolean(values.mock);
  if (!dryRun) prices = await loadPrices(process.env.KEEL_EXP_PRICES || new URL("./trials/prices.json", import.meta.url));
  const confirmed = Boolean(values["spend-cap-confirmed"]);
  const out = path.join(path.dirname(repoDir), "keel-exp-runs");
  await mkdir(out, { recursive: true });
  const dir = await mkdtemp(path.join(out, dryRun ? "smoke-mock-" : "smoke-"));
  const members = values.agents?.split(",").map((id) => id.trim()) ?? defaultMembers;
  if (!members.length || new Set(members).size !== members.length || members.some((id) => !defaultMembers.includes(id))) {
    throw new Error(`成员只能从这些里选：${defaultMembers.join(",")}`);
  }
  const rows = members.map((id) => ({ id }));
  const brain = { id: secretaryId };
  let known = 0;
  let unknown = false;
  let reason = dryRun || confirmed ? null : "未确认外部 3 USD 硬上限及本地秘书，未启动 CLI";
  let agents = [];
  let configs = {};
  async function check(row, brainOnly) {
    try {
      const remaining = Number(Math.max(0, cap - known).toFixed(6));
      await isolated(dir, row, { dryRun, remaining, brain: brainOnly, agents }, brainOnly ? smokeSecretary.bind(null, row) : smokeMember.bind(null, row));
    } catch (error) {
      row.note = diagnostic(error);
      row.passed = false;
    }
  }
  try {
    if (!reason) {
      if (!dryRun) warnMissingClaudeConfig(members);
      agents = await loadExperimentAgents({ dryRun, agentIds: members, secretary: true });
      configs = await readModelConfigs(agents);
      printModelConfigs([...members, secretaryId], configs, dryRun);
    }
    for (const row of rows) {
      if (reason) break;
      await check(row, false);
      if (row.attempted && row.cost == null && !dryRun) {
        unknown = true;
        reason = "用量缺账，剩余预算无法核实";
      }
      known += row.cost ?? 0;
      if (row.budgetExhausted || known >= cap) reason = "报告费用达到预算，不再启动成员或秘书";
      if (row.shutdown === "强制退出" || (row.attempted && row.shutdown !== "已退出")) {
        reason = "内核未正常退出，停止后续调用";
      }
    }
    if (!reason) {
      await check(brain, true);
      known += brain.cost ?? 0;
      if (brain.cost > 0 && !dryRun) reason = "本地秘书回报非零费用，请核对计费来源";
    }
  } finally {
    const reportPath = path.join(dir, "smoke-report.md");
    await writeFile(reportPath, report(rows, brain, { dryRun, known, unknown, reason, configs }), "utf8");
    console.log(reportPath);
  }
  if (reason || !rows.every(({ passed }) => passed) || !brain.passed) process.exitCode = 1;
}

if (isMain(import.meta.url)) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    console.error(`冒烟未通过：${diagnostic(error)}。`);
    process.exitCode = 1;
  }
}
