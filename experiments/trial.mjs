import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { parseArgs } from "node:util";
import { isMain, localProcessEnv, readJson, repoDir, sortTasks, writeJson } from "./common.mjs";
import { defaultMembers, experimentAgents, warnMissingClaudeConfig } from "./members.mjs";
import { printModelConfigs, readModelConfigs, readRunModelEvidence } from "./models.mjs";
import { activeRuns, exportRound, launchKernel, readEvents } from "./run.mjs";
import { humanRequests, trialReport } from "./trial-report.mjs";
import { loadPrices, summarizeRunCosts } from "./usage.mjs";

const usage = "node experiments/trial.mjs --repo <仓库> --cards <清单.json> --budget-usd <美元> [--agents <逗号分隔的成员>] [--timeout-min 180] [--dry-run]";
const expectedModels = { "codex-member": "gpt-6.3-astra" };
const duration = (value) => Number.isSafeInteger(value) && value > 0 && value <= 2_147_483_647;
const nonempty = (value) => typeof value === "string" && value.trim().length > 0;

export function trialOptions(args) {
  const { values } = parseArgs({ args, options: {
    repo: { type: "string" }, cards: { type: "string" }, agents: { type: "string" },
    "budget-usd": { type: "string" }, "timeout-min": { type: "string", default: "180" },
    "dry-run": { type: "boolean", default: false },
  } });
  const agentIds = values.agents?.split(",").map((id) => id.trim()) ?? defaultMembers;
  const dryRun = values["dry-run"];
  const budgetUsd = Number(values["budget-usd"]);
  const timeoutMs = Math.round(Number(values["timeout-min"]) * 60_000);
  if (!nonempty(values.repo) || !nonempty(values.cards) || !nonempty(values["budget-usd"]) || !duration(timeoutMs)
    || !Number.isFinite(budgetUsd) || budgetUsd < 0 || (!dryRun && !budgetUsd) || agentIds.length < 2
    || new Set(agentIds).size !== agentIds.length || agentIds.some((id) => !defaultMembers.includes(id))) throw new Error(usage);
  return { repo: path.resolve(values.repo), cards: values.cards, agentIds, budgetUsd, timeoutMs, dryRun };
}

export function trialCards(cards) {
  if (!Array.isArray(cards)) throw new Error("清单应为任务数组");
  const keys = new Map();
  const tasks = cards.map(({ id, title, summary, critical = false, dependsOn = [], allowedPaths, acceptanceCommand, timeoutMs }) => {
    const key = id ?? title;
    if (![title, key, summary].every(nonempty) || !Array.isArray(dependsOn) || typeof critical !== "boolean"
      || !duration(timeoutMs) || !Array.isArray(allowedPaths)) throw new Error(`任务字段无效：${title}`);
    for (const name of new Set([key, title])) {
      if (keys.has(name)) throw new Error(`任务标题或编号重复：${name}`);
      keys.set(name, key);
    }
    return { key, title, summary, critical, dependsOn, allowedPaths, acceptanceCommand, timeoutMs };
  });
  for (const task of tasks) task.dependsOn = task.dependsOn.map((name) => keys.get(name) ?? name);
  return sortTasks(tasks, (command) => {
    if (!nonempty(command)) throw new Error("任务缺少验收命令");
  });
}

function clone(repo, cwd) {
  const git = (...args) => execFileSync("git", args, {
    env: localProcessEnv(), windowsHide: true, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  git("clone", "--local", "--no-hardlinks", "--template=", "--", repo, cwd);
  git("-C", cwd, "remote", "remove", "origin");
  git("-C", cwd, "config", "core.hooksPath", ".git/keel-exp-hooks");
  git("-C", cwd, "config", "commit.gpgSign", "false");
  return git("-C", cwd, "rev-parse", "HEAD");
}

async function seed(api, tasks, metadata, mockTransfer) {
  await api("POST", "/api/intent", { title: "项目试用", summary: "只处理清单任务，不拆分新任务。仅在分配的工作目录内修改允许的文件。" });
  for (const task of tasks) {
    const { title, summary, allowedPaths, timeoutMs, critical } = task;
    const acceptanceCommand = metadata.dryRun ? "node --version" : task.acceptanceCommand;
    const { item } = await api("POST", "/api/items", {
      zone: "tasks", kind: "task", title, summary: `${summary}\n\n允许修改：${allowedPaths.join("、")}\n验收命令：${acceptanceCommand}`,
      payload: { allowedPaths, timeoutMs, critical, acceptanceCommand,
        dependsOn: task.dependsOn.map((key) => metadata.itemIds[key]), autonomy: { selfClaim: false, review: "peer" },
        ...(metadata.dryRun && task.key === mockTransfer ? { mockTransfer: true } : {}),
      },
    });
    metadata.itemIds[task.key] = item.id;
  }
}

export function readyCards(tasks, itemIds, byId, active) {
  const busy = new Set(Array.from(active.values(), (run) => run.itemId));
  const resolved = (key) => byId.get(itemIds[key]).status === "resolved";
  return tasks.filter((task) => !resolved(task.key) && task.dependsOn.every((key) => resolved(key) && !busy.has(itemIds[key])));
}

async function supervise(api, metadata, tasks, events, prices) {
  const { itemIds, budgetUsd, timeoutMs } = metadata;
  const deadline = Date.parse(metadata.startedAt) + timeoutMs;
  const opened = new Set();
  const usage = new Map();
  let lastChange = Date.now();
  let cost = 0;
  for (;;) {
    if (Date.now() >= deadline) return "timeout";
    const offset = events.length;
    await readEvents(api, events);
    if (events.length !== offset) {
      lastChange = Date.now();
      const { runs } = await api("GET", "/api/runs?limit=200");
      for (const run of runs) usage.set(run.runId, run);
      cost = summarizeRunCosts(events, usage.values(), prices).knownCostUsd;
      for (const event of events.slice(offset)) {
        if (["owner.claimed", "item.reviewed", "task.escalated", "task.blocked", "divergence.opened", "run.finished"].includes(event.kind)) {
          console.log(event.kind, event.refId, event.payload.owner ?? event.payload.to ?? event.actor,
            event.payload.verdict ?? event.payload.state ?? "", `$${cost.toFixed(4)}`);
        }
      }
    }
    const budget = await api("GET", "/api/budget");
    const { items } = await api("GET", "/api/board");
    const byId = new Map(items.map((item) => [item.id, item]));
    const active = activeRuns(events);
    const ready = readyCards(tasks, itemIds, byId, active);
    const idle = active.size === 0;
    if (idle && !ready.length) return "completed";
    if (budget.exhausted || (budgetUsd && cost + (budget.reservedCostUsd ?? 0) >= budgetUsd)) {
      if (idle && !budget.reservedCostUsd) return "budget_exhausted";
      await pause(metadata.dryRun ? 150 : 1000);
      continue;
    }
    const pending = ready.filter((task) => !humanRequests(byId.get(itemIds[task.key]), items, events).length);
    if (idle && !pending.length) return "blocked";
    if (idle && Date.now() - lastChange > 120_000 && !pending.some((task) => byId.get(itemIds[task.key]).payload.pendingEscalation)) {
      metadata.stalled = pending.map((task) => task.key);
      return "blocked";
    }
    for (const { key } of pending) {
      if (opened.has(key)) continue;
      await api("PATCH", `/api/items/${itemIds[key]}`, { actor: "trial", payload: { autonomy: { selfClaim: true, review: "peer" } } });
      opened.add(key);
    }
    await pause(metadata.dryRun ? 150 : 1000);
  }
}

export async function runTrial({ repo, cards, mockTransfer, ...options }, rootDir = path.join(path.dirname(repoDir), "keel-exp-runs")) {
  const tasks = trialCards(await readJson(cards));
  const root = await readJson(path.join(repoDir, "keel.agents.json"));
  const agents = experimentAgents(root, { ...options, codexModel: expectedModels["codex-member"],
    codexProfile: process.env.KEEL_TRIAL_CODEX_PROFILE });
  for (const agent of agents) agent.costTier = root.agents.find(({ id }) => agent.id === id).costTier;
  const prices = await loadPrices(process.env.KEEL_EXP_PRICES || new URL("./trials/prices.json", import.meta.url));
  if (options.agentIds.includes("codex-member") && prices.members["codex-member"] !== expectedModels["codex-member"]) {
    throw new Error("价格表中的 Codex 型号与试用配置不符");
  }
  await mkdir(rootDir, { recursive: true });
  const dir = await mkdtemp(path.join(rootDir, `trial-${new Date().toISOString().replaceAll(":", "-")}-`));
  console.log(`试用目录 ${dir}`);
  const cwd = path.join(dir, "repo");
  const initialCommit = clone(repo, cwd);
  const out = path.join(dir, "out");
  const state = path.join(dir, ".keel-exp");
  await mkdir(out);
  await mkdir(state);
  const configPath = path.join(state, "keel.agents.json");
  const autonomy = { enabled: true, claimMode: "cascade", defaultReview: "peer", defaultSelfClaim: false,
    preReviewCheck: true, reviewSpotCheckRate: 0.1, maxRejectionsBeforeEscalate: 2,
    keyReviewer: "codex-member", selfCheckAdapters: ["pi-cli"], secretaryBrainAgentId: null };
  const budget = { maxCostUsd: options.budgetUsd || null, maxWallMs: options.timeoutMs };
  await writeFile(configPath, JSON.stringify({ agents, autonomy, budget }, null, 2), { mode: 0o600 });
  await writeJson(path.join(out, "tasks.json"), tasks);
  await writeJson(path.join(out, "prices.json"), prices);
  if (!options.dryRun) warnMissingClaudeConfig(options.agentIds);
  const modelConfigs = await readModelConfigs(agents);
  printModelConfigs(options.agentIds, modelConfigs, options.dryRun, expectedModels);
  const metadata = { ...options, project: "trial", initialCommit, expectedModels, modelConfigs, autonomy,
    startedAt: new Date().toISOString(), itemIds: Object.create(null), outcome: "error" };
  const events = [];
  const child = launchKernel(cwd, configPath, { ...options, trial: true });
  let api;
  let snapshot;
  try {
    const address = await child.ready();
    api = address.api;
    metadata.kernelPort = address.port;
    await seed(api, tasks, metadata, mockTransfer);
    metadata.outcome = await supervise(api, metadata, tasks, events, prices);
  } catch (error) {
    if (error.code !== "BUDGET_EXHAUSTED") throw error;
    metadata.outcome = "budget_exhausted";
  } finally {
    try {
      if (api) snapshot = await exportRound({ api, child, events, out });
    } finally {
      metadata.shutdown = await child.stop();
      metadata.finishedAt = new Date().toISOString();
      if (snapshot) metadata.runModelEvidence = await readRunModelEvidence(metadata, { events, runs: snapshot.runs });
      await writeJson(path.join(out, "run.json"), metadata);
      if (snapshot) await writeFile(path.join(out, "report.md"), trialReport({ metadata, tasks, prices, events, ...snapshot }));
    }
  }
  console.log(`试用结束：${metadata.outcome}`);
  return { dir, metadata };
}

if (isMain(import.meta.url)) {
  try {
    if (process.argv.includes("--help")) console.log(usage);
    else {
      const { metadata } = await runTrial(trialOptions(process.argv.slice(2)));
      if (metadata.outcome !== "completed") process.exitCode = 2;
    }
  } catch (error) {
    console.error(error.cmd ? "克隆失败，请检查本地仓库及其提交。" : error.message, error.cause?.code ?? error.cause?.message ?? "");
    process.exitCode = 1;
  }
}
