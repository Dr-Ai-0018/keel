import { fork, spawnSync } from "node:child_process";
import { appendFile, cp, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { parseArgs } from "node:util";
import {
  acceptanceWorkspace, experimentsDir, human, isMain, localProcessEnv, readJson, repoDir, runAcceptance,
  sortTasks, tailFeedback, terminateTree, writeJson,
} from "./common.mjs";

const fixedSlots = { record: 0, storage: 0, add: 1, report: 1, transfer: 0, cli: 1, e2e: 1, docs: 0 };
const conditions = ["C0", "C1", "C2", "C3"];
const usage = "node experiments/run.mjs --project ledgerlite --condition C0|C1|C2|C3 --rep 1 "
  + "--agents claude-member,codex-member --budget-usd <n> --timeout-min <n> [--dry-run]";
const pollMs = 200;
const runsLimit = 200;
const unsupportedRoute = (error) => error.status === 404 && error.code === "ROUTE_NOT_FOUND";
const itemPath = (id) => `/api/items/${encodeURIComponent(id)}`;
const runPath = (id) => `/api/runs/${encodeURIComponent(id)}`;

function optionsFromArgs(args) {
  const { values } = parseArgs({
    args,
    options: {
      project: { type: "string" }, condition: { type: "string" }, rep: { type: "string" },
      agents: { type: "string" }, "budget-usd": { type: "string" }, "timeout-min": { type: "string" },
      "dry-run": { type: "boolean", default: false },
    },
  });
  const { project, condition } = values;
  const rep = Number(values.rep);
  const agentIds = (values.agents ?? "").split(",").map((id) => id.trim());
  const budgetUsd = values["budget-usd"]?.trim() ? Number(values["budget-usd"]) : NaN;
  const timeoutMs = Math.round(Number(values["timeout-min"]) * 60_000);
  const dryRun = values["dry-run"];
  if (project !== "ledgerlite" || !conditions.includes(condition) || !Number.isSafeInteger(rep) || rep < 1
      || agentIds.length < 2 || agentIds.some((id) => !/^[a-z0-9_-]+$/i.test(id) || id === "pi-member")
      || agentIds.length !== new Set(agentIds).size || !Number.isFinite(budgetUsd) || budgetUsd < 0
      || (!dryRun && budgetUsd === 0) || !Number.isSafeInteger(timeoutMs) || timeoutMs < 500
      || timeoutMs > 2_147_483_647) {
    throw new Error(usage);
  }
  return { project, condition, rep, agentIds, budgetUsd, timeoutMs, dryRun };
}

function git(cwd, ...args) {
  const result = spawnSync("git", args, {
    cwd, env: { ...localProcessEnv(), GIT_COMMITTER_DATE: "2026-12-10T00:00:00Z" },
    encoding: "utf8", windowsHide: true, timeout: 15_000,
  });
  if (result.status !== 0) throw new Error(`实验 Git 操作失败（${args[0]}）。请确认 Git 和提交身份可用。`);
  return result.stdout.trim();
}

async function prepareWorkspace(projectDir, cwd) {
  await cp(projectDir, cwd, { recursive: true });
  git(cwd, "init", "--initial-branch=main", "--object-format=sha1", "--template=");
  await mkdir(path.join(cwd, ".git", "info"), { recursive: true });
  await writeFile(path.join(cwd, ".git", "info", "exclude"), "/out/\n/.keel-exp/\n");
  git(cwd, "config", "user.name", git(repoDir, "config", "--get", "user.name"));
  git(cwd, "config", "user.email", git(repoDir, "config", "--get", "user.email"));
  git(cwd, "config", "core.autocrlf", "false");
  git(cwd, "config", "commit.gpgSign", "false");
  git(cwd, "config", "core.hooksPath", ".git/keel-exp-hooks");
  git(cwd, "add", "--all");
  git(cwd, "-c", "commit.gpgSign=false", "commit", "--date=2026-12-10T00:00:00Z", "-m", "chore: 初始化 LedgerLite 实验模板");
  return {
    // A Git tree is content-addressed and reproducible across local identities and commit times.
    initialTree: git(cwd, "rev-parse", "HEAD^{tree}"),
    initialCommit: git(cwd, "rev-parse", "HEAD"),
  };
}

async function prepareAgents(configPath, { dryRun, agentIds, condition }) {
  const ids = condition === "C1" ? [...agentIds, "pi-member"] : agentIds;
  let descriptors;
  if (dryRun) {
    descriptors = ids.map((id) => ({ id, name: id, adapter: "mock", capabilities: [] }));
  } else {
    const config = await readJson(path.join(repoDir, "keel.agents.json")).catch(() => {
      throw new Error("无法读取项目成员配置");
    });
    descriptors = ids.map((id) => {
      const agent = config.agents.find((entry) => entry.id === id);
      if (!agent) throw new Error(`项目配置缺少成员 ${id}`);
      const { cwd: _cwd, ...descriptor } = agent;
      return descriptor;
    });
  }
  await writeFile(configPath, JSON.stringify({
    agents: descriptors.map((agent) => ({ ...agent, role: agent.id === "pi-member" ? "secretary" : "member" })),
  }, null, 2) + "\n", { mode: 0o600 });
}

async function request(baseUrl, method, route, body, timeoutMs = 5_000) {
  const response = await fetch(baseUrl + route, {
    method, signal: AbortSignal.timeout(timeoutMs),
    ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  });
  const data = await response.json();
  if (!response.ok) {
    const error = new Error(`${method} ${route} 返回 HTTP ${response.status}`);
    error.status = response.status;
    error.code = data.code;
    throw error;
  }
  return data;
}

function launchKernel(cwd, configPath, options) {
  const env = options.dryRun ? localProcessEnv() : { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(NODE_OPTIONS|KEEL_(URL|RUN_ID|RUN_TOKEN|AGENT_ID)|GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY))$/i.test(key)) delete env[key];
  }
  const child = fork(path.join(experimentsDir, "kernel-child.mjs"), options.dryRun ? ["--mock"] : [], {
    cwd, env: {
      ...env,
      KEEL_HOST: "127.0.0.1", KEEL_PORT: "0",
      KEEL_WORKSPACE_DIR: cwd, KEEL_AGENTS_CONFIG: configPath,
      KEEL_DB_PATH: path.join(cwd, ".keel-exp", "keel.sqlite"),
      KEEL_AUTO_WAKE: options.condition === "C3" ? "1" : "0",
      KEEL_RUN_TIMEOUT_MS: String(options.timeoutMs),
    },
    execArgv: [], detached: process.platform !== "win32",
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  const exited = new Promise((resolve) => {
    child.once("error", () => resolve({ error: true }));
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  async function ready() {
    const address = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve(null), 10_000);
      const finish = (message) => {
        clearTimeout(timer);
        child.off("message", finish);
        resolve(message);
      };
      child.once("message", finish);
      void exited.then(() => finish(null));
    });
    if (!Number.isInteger(address?.port) || address.port === 4318) {
      throw new Error("实验内核未能在独立端口启动");
    }
    return {
      port: address.port,
      api: (...args) => request(`http://127.0.0.1:${address.port}`, ...args),
    };
  }
  async function stop() {
    if (child.connected) child.send("stop", () => {});
    const grace = await Promise.race([exited, pause(3_000, null, { ref: false })]);
    if (grace) return { forced: false, ...grace };
    terminateTree(child);
    const forced = await Promise.race([exited, pause(8_000, null, { ref: false })]);
    if (!forced) throw new Error("实验内核未确认退出");
    return { forced: true, ...forced };
  }
  async function quiesce() {
    if (!child.connected) return;
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => finish(new Error("实验内核未确认停止调度")), 3_000);
      function finish(error) {
        clearTimeout(timer);
        child.off("message", onMessage);
        if (error) reject(error);
        else resolve();
      }
      function onMessage(message) {
        if (message === "quiesced") finish();
      }
      child.on("message", onMessage);
      child.send("quiesce", (error) => { if (error) finish(error); });
    });
  }
  return { pid: child.pid, ready, quiesce, stop };
}

async function readEvents(api, events) {
  let cursor = events.at(-1)?.seq ?? 0;
  for (;;) {
    const { events: page } = await api("GET", `/api/events?afterSeq=${cursor}&limit=100`);
    if (page.length === 0) return;
    if (!(page.at(-1).seq > cursor)) throw new Error("账本分页游标没有前进");
    events.push(...page);
    cursor = page.at(-1).seq;
  }
}

function activeRunIds(events) {
  const ids = new Set();
  for (const { kind, payload } of events) {
    if (kind === "run.started" || kind === "run.queued") ids.add(payload.runId);
    if (kind === "run.finished" || kind === "run.cancelled") ids.delete(payload.runId);
  }
  return ids;
}

async function exportRuns(api, events) {
  const { runs } = await api("GET", `/api/runs?limit=${runsLimit}`);
  const byId = new Map(runs.map((run) => [run.runId, run]));
  // The list endpoint caps results. Recover older records by ID from the complete ledger.
  for (const { kind, payload } of events) {
    if (!["run.started", "run.queued", "run.finished", "run.cancelled"].includes(kind)) continue;
    if (!payload.runId || byId.has(payload.runId)) continue;
    const { run } = await api("GET", runPath(payload.runId));
    const { output, resultBlock, progress, artifacts, ...summary } = run;
    byId.set(summary.runId, summary);
  }
  return [...byId.values()].sort((a, b) => a.startedAt.localeCompare(b.startedAt));
}

async function configure(api, options, log, metadata) {
  const swarm = options.condition === "C2" || options.condition === "C3";
  async function patchOptional(route, patch) {
    try {
      await api("PATCH", route, patch);
      return true;
    } catch (error) {
      if (!unsupportedRoute(error)) throw error;
      await log(`${route} 尚未提供，跳过配置`);
      return false;
    }
  }
  metadata.interfaces.budget = await patchOptional("/api/budget", {
    maxCostUsd: options.dryRun ? null : options.budgetUsd,
    maxWallMs: options.timeoutMs,
  });
  metadata.interfaces.autonomy = await patchOptional("/api/config/autonomy", {
    enabled: swarm,
    defaultSelfClaim: swarm,
    defaultReview: swarm ? "peer" : "human",
    autoApproveSubtasks: options.condition === "C3",
    secretaryBrainAgentId: options.condition === "C1" ? "pi-member" : null,
  });
  if (swarm && !metadata.interfaces.autonomy) throw new Error("自治配置接口未就绪，无法运行此条件");
}

async function seed(api, tasks, options) {
  const ids = new Map();
  const swarm = options.condition === "C2" || options.condition === "C3";
  const communication = options.condition === "C3"
    ? "可用 Keel 邮件、分歧和子卡与成员协作。"
    : "本条件只执行卡片与复核，请勿主动发邮件或拆子卡。互审有争议时按 Keel 流程升级。";
  await api("POST", "/api/intent", {
    title: "LedgerLite", summary: `${communication} 保留题目种子和 checks/ 验收用例，可新增项目自己的测试。`,
  });
  for (const task of tasks) {
    const dependsOn = task.dependsOn.map((key) => ids.get(key));
    const keel = { ...task.payload?.keel };
    const parent = keel.parentId ?? keel.parent;
    if (parent) {
      delete keel.parent;
      keel.parentId = ids.get(parent);
    }
    const { item } = await api("POST", "/api/items", {
      zone: "tasks", kind: "task", title: task.title,
      summary: `${task.body}\n\n验收命令：${task.acceptance}`,
      payload: {
        ...task.payload, keel, dependsOn,
        exp: { key: task.key, category: keel.tag ?? null, acceptance: task.acceptance },
        autonomy: { selfClaim: false, review: swarm ? "peer" : "human" },
      },
    });
    ids.set(task.key, item.id);
  }
  return Object.fromEntries(ids);
}

async function supervise({ api, cwd, tasks, metadata, log, events, actions, deadline }) {
  const { condition, agentIds, itemIds } = metadata;
  const swarm = condition === "C2" || condition === "C3";
  const assigned = new Set();
  const claimable = new Set();
  let budgetReached = false;
  for (;;) {
    await readEvents(api, events);
    const active = activeRunIds(events);
    const { items } = await api("GET", "/api/board");
    const byId = new Map(items.map((item) => [item.id, item]));
    const allResolved = tasks.every((task) => byId.get(itemIds[task.key])?.status === "resolved")
      && items.filter((item) => item.zone === "tasks").every((item) => item.status === "resolved")
      && (!swarm || !items.some((item) => item.zone === "divergences" && item.status === "active"));
    if (allResolved && active.size === 0) return "resolved";
    if (Date.now() >= deadline) return budgetReached ? "budget_exhausted" : "timeout";
    if (metadata.interfaces.budget && !budgetReached) {
      const budget = await api("GET", "/api/budget");
      budgetReached = budget.exhausted === true
        || events.some((event) => event.kind === "budget.exhausted");
      if (budgetReached) await log("预算耗尽，停止派活，等待已开始的运行");
    }
    if (budgetReached) {
      if (active.size === 0) return "budget_exhausted";
      await pause(pollMs);
      continue;
    }
    const ready = (task) => task.dependsOn.every((key) => byId.get(itemIds[key])?.status === "resolved");
    if (swarm) {
      for (const task of tasks) {
        const id = itemIds[task.key];
        if (claimable.has(id) || !ready(task) || byId.get(id)?.status !== "active") continue;
        await api("PATCH", itemPath(id), { actor: "experiment-harness", payload: { autonomy: { selfClaim: true, review: "peer" } } });
        claimable.add(id);
      }
      for (const item of items) {
        if (item.zone !== "divergences" || item.status !== "active") continue;
        const first = item.payload.options?.[0];
        if (!first?.id) throw new Error("升级分歧缺少可选方案");
        await api("POST", "/api/sovereign/decide", {
          divergenceId: item.id, actor: human, action: "adopt", chosenOptionId: first.id,
          note: "实验按预先约定采纳第一个选项。",
        });
        await log(`分歧 ${item.id} 已选第一个方案 ${first.id}`);
      }
    } else if (active.size === 0) {
      const pending = tasks.find((task) => byId.get(itemIds[task.key])?.ownerState === "reviewing");
      if (pending) {
        const id = itemIds[pending.key];
        const result = await runAcceptance(pending, acceptanceWorkspace(cwd, events, id),
          Math.min(60_000, deadline - Date.now()));
        if (Date.now() >= deadline) return "timeout";
        const verdict = result.passed ? "approve" : "changes";
        await api("POST", `${itemPath(id)}/review`, {
          actor: human, verdict,
          comment: result.passed ? "自动验收通过" : tailFeedback(result.output || "验收失败或超时"),
        });
        await log(`复核 ${pending.key} → ${verdict}`);
      } else {
        const task = tasks.find((entry) => !assigned.has(entry.key) && ready(entry));
        if (!task) throw new Error("没有可派卡片。请检查未提交运行或合并失败的卡片。");
        const id = itemIds[task.key];
        let agentId = agentIds[fixedSlots[task.key]];
        let source = "fixed";
        if (condition === "C1") {
          if (metadata.interfaces.autonomy) {
            // Leave time for the secretary adapter to cancel its subprocess before the HTTP deadline.
            await api("PATCH", "/api/config/autonomy", {
              secretaryBrainTimeoutMs: Math.min(60_000, Math.max(500, deadline - Date.now() - 1500)),
            });
          }
          const recommendation = await api("GET", `${itemPath(id)}/recommend`, undefined,
            Math.min(65_000, Math.max(1, deadline - Date.now())));
          agentId = recommendation.candidates?.[0]?.agentId;
          source = recommendation.source ?? "recommend";
        }
        if (!agentIds.includes(agentId)) throw new Error("派活人选不在本轮成员名单中");
        if (Date.now() >= deadline) return "timeout";
        const assignedRun = await api("POST", `${itemPath(id)}/assign`, {
          agentId, skipReview: false, timeoutMs: Math.max(500, deadline - Date.now()),
        });
        assigned.add(task.key);
        actions.push({ kind: "assign", itemId: id, agentId, runId: assignedRun.runId, source });
        await log(`派活 ${task.key} → ${agentId}`);
      }
    }
    await pause(pollMs);
  }
}

export async function runExperiment(options) {
  const projectDir = path.join(experimentsDir, "projects", options.project);
  const tasks = sortTasks(await readJson(path.join(projectDir, "tasks.json")));
  const runsDir = path.join(path.dirname(repoDir), "keel-exp-runs");
  await mkdir(runsDir, { recursive: true });
  const stamp = new Date().toISOString().replaceAll(":", "-");
  const cwd = await mkdtemp(path.join(runsDir, `${options.project}-${options.condition}-r${options.rep}-${stamp}-`));
  const initial = await prepareWorkspace(projectDir, cwd);
  const out = path.join(cwd, "out");
  const stateDir = path.join(cwd, ".keel-exp");
  await mkdir(out);
  await mkdir(stateDir);
  const log = (message) => appendFile(path.join(out, "run.log"), `${new Date().toISOString()} ${message}\n`);
  const configPath = path.join(stateDir, "keel.agents.json");
  await prepareAgents(configPath, options);
  await writeJson(path.join(out, "tasks.json"), tasks);
  const startedAt = new Date();
  const deadline = startedAt.getTime() + options.timeoutMs;
  const metadata = { ...options, ...initial, startedAt: startedAt.toISOString(), interfaces: {}, itemIds: {} };
  const events = [];
  const actions = [];
  const child = launchKernel(cwd, configPath, options);
  metadata.kernelPid = child.pid;
  console.log(`实验运行目录 ${cwd}`);
  let api;
  let failure;
  try {
    const address = await child.ready();
    api = address.api;
    metadata.kernelPort = address.port;
    await api("GET", "/api/health");
    await log(`内核已启动，PID ${child.pid}，端口 ${address.port}`);
    await configure(api, options, log, metadata);
    metadata.itemIds = await seed(api, tasks, options);
    metadata.outcome = await supervise({ api, cwd, tasks, metadata, log, events, actions, deadline });
  } catch (error) {
    if (error.code === "BUDGET_EXHAUSTED") metadata.outcome = "budget_exhausted";
    else if (Date.now() >= deadline && error.name === "TimeoutError") metadata.outcome = "timeout";
    else {
      metadata.outcome = "error";
      failure = error;
    }
  } finally {
    try {
      if (api) {
        await child.quiesce();
        await readEvents(api, events);
        for (const runId of activeRunIds(events)) {
          await api("POST", `${runPath(runId)}/cancel`, { actor: "experiment-cleanup" });
        }
        for (let attempt = 0; attempt < 20; attempt++) {
          const { agents } = await api("GET", "/api/agents");
          if (agents.every((agent) => agent.status !== "running" && !agent.queueLength)) break;
          await pause(pollMs);
        }
        await readEvents(api, events);
        await writeJson(path.join(out, "events.json"), events);
        await writeJson(path.join(out, "runs.json"), await exportRuns(api, events));
        await writeJson(path.join(out, "board.json"), (await api("GET", "/api/board")).items);
      }
    } catch (error) {
      failure ??= error;
    } finally {
      try {
        metadata.shutdown = await child.stop();
      } catch (error) {
        failure ??= error;
      }
      if (failure) metadata.outcome = "error";
      metadata.finishedAt = new Date().toISOString();
      await writeJson(path.join(out, "actions.json"), actions);
      await writeJson(path.join(out, "run.json"), metadata);
      await log(`结束状态 ${metadata.outcome}，内核退出已确认 ${Boolean(metadata.shutdown)}`);
    }
  }
  if (failure) throw failure;
  console.log(`本轮结束 ${metadata.outcome}`);
  return { cwd, metadata };
}

if (isMain(import.meta.url)) {
  if (process.argv.includes("--help")) console.log(usage);
  else {
    try {
      await runExperiment(optionsFromArgs(process.argv.slice(2)));
    } catch (error) {
      console.error(error.code === "ERR_PARSE_ARGS_UNKNOWN_OPTION" ? usage : error.message);
      process.exitCode = 1;
    }
  }
}
