import { fork, spawnSync } from "node:child_process";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { parseArgs } from "node:util";
import {
  acceptanceWorkspace, experimentsDir, human, isMain, localProcessEnv, readJson, repoDir, runAcceptance,
  sortTasks, tailFeedback, terminateTree, writeJson,
} from "./common.mjs";
import { defaultMembers, loadExperimentAgents, secretaryId, warnMissingClaudeConfig, writeAgents } from "./members.mjs";
import { analyze } from "./metrics.mjs";
import { buildProfiles, formatProfileBrief } from "./profiles.mjs";
import { existsSync } from "node:fs";
import { hasConflictDecision, isOpenMergeConflict, mergeConflictOption, recoverMergeConflicts } from "./merge-conflicts.mjs";
import { printModelConfigs, readModelConfigs, readRunModelEvidence } from "./models.mjs";
import { recoverSubmissions, trackUnsubmitted } from "./submissions.mjs";
import { loadPrices, summarizeRunCosts } from "./usage.mjs";
import { copyMemberProject, publicTask } from "./grading.mjs";

const conditions = ["C0", "C1", "C2", "C3", "C4"];

const isSwarm = (condition) => ["C2", "C3", "C4"].includes(condition);
const isFullAuto = (condition) => condition === "C3" || condition === "C4";

const reviewerCostRank = ["pi-member", "dsh-member", "codex-member", "claude-member", "agy-member", "grok-member"];
const usage = "node experiments/run.mjs --project ledgerlite|ledgerlite-hard --condition C0|C1|C2|C3|C4 --rep 1 [--protocol 1|2] "
  + "[--agents <ids>] --budget-usd <n> [--prices <file>] --timeout-min <n> [--stall-min <n>] "
  + "[--dry-run [--keep-dry-run] [--mock-decline-offers] [--mock-no-submit <agentId>] [--mock-block-conflicts]]";
const pollMs = 200;
const runsLimit = 200;
const itemPath = (id) => `/api/items/${encodeURIComponent(id)}`;
const runPath = (id) => `/api/runs/${encodeURIComponent(id)}`;

export function optionsFromArgs(args) {
  const { values } = parseArgs({
    args,
    options: {
      project: { type: "string" }, condition: { type: "string" }, rep: { type: "string" },
      agents: { type: "string" }, "budget-usd": { type: "string" }, "timeout-min": { type: "string" },
      prices: { type: "string" },
      "stall-min": { type: "string", default: "2" },
      "dry-run": { type: "boolean", default: false },
      "keep-dry-run": { type: "boolean", default: false },
      protocol: { type: "string", default: "1" },
      "mock-decline-offers": { type: "boolean", default: false },
      "mock-no-submit": { type: "string" },
      "mock-block-conflicts": { type: "boolean", default: false },
    },
  });
  const { project, condition } = values;
  const rep = Number(values.rep);
  const agentIds = values.agents === undefined ? defaultMembers : values.agents.split(",").map((id) => id.trim());
  const budgetUsd = values["budget-usd"]?.trim() ? Number(values["budget-usd"]) : NaN;
  const timeoutMs = Math.round(Number(values["timeout-min"]) * 60_000);
  const stallMs = Math.round(Number(values["stall-min"]) * 60_000);
  const dryRun = values["dry-run"];
  const mockDeclineOffers = values["mock-decline-offers"];
  const mockNoSubmit = values["mock-no-submit"];
  const mockBlockConflicts = values["mock-block-conflicts"];
  const keepDryRun = values["keep-dry-run"];
  const protocol = Number(values.protocol);
  if (!["ledgerlite", "ledgerlite-hard"].includes(project) || !conditions.includes(condition) || !Number.isSafeInteger(rep) || rep < 1
      || agentIds.length < (condition === "C0" ? 1 : 2) || agentIds.some((id) => !defaultMembers.includes(id))
      || agentIds.length !== new Set(agentIds).size || !Number.isFinite(budgetUsd) || budgetUsd < 0
      || (!dryRun && budgetUsd === 0) || !Number.isSafeInteger(timeoutMs) || timeoutMs < 500
      || timeoutMs > 2_147_483_647 || !Number.isSafeInteger(stallMs) || stallMs < 500
      || (mockDeclineOffers && (!dryRun || !isSwarm(condition)))
      || (mockBlockConflicts && (!dryRun || !isSwarm(condition)))
      || ![1, 2].includes(protocol) || (condition === "C4" && protocol !== 2)
      || (mockNoSubmit !== undefined && (!dryRun || !agentIds.includes(mockNoSubmit)))
      || (keepDryRun && !dryRun)) {
    throw new Error(usage);
  }
  return { project, condition, rep, agentIds, budgetUsd, timeoutMs, stallMs, dryRun, mockDeclineOffers,
    mockNoSubmit, mockBlockConflicts, keepDryRun, protocol, pricesFile: values.prices };
}

function git(cwd, ...args) {
  const result = spawnSync("git", args, {
    cwd, env: { ...localProcessEnv(), GIT_COMMITTER_DATE: "2026-12-10T00:00:00Z" },
    encoding: "utf8", windowsHide: true, timeout: 15_000,
  });
  if (result.status !== 0) throw new Error(`实验 Git 操作失败（${args[0]}）。请确认 Git 和提交身份可用。`);
  return result.stdout.trim();
}

export async function prepareWorkspace(projectDir, cwd) {
  await copyMemberProject(projectDir, cwd);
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

// The kernel can pause for a few seconds during Git work and then drop idle keep-alive
// connections; a read that hits one of those is safe to send again.
async function send(url, init, retries) {
  try {
    return await fetch(url, init);
  } catch (error) {
    if (retries <= 0 || error?.name !== "TypeError") throw error;
    await new Promise((resolve) => setTimeout(resolve, 500));
    return send(url, init, retries - 1);
  }
}

async function request(baseUrl, method, route, body, timeoutMs = 30_000) {
  const response = await send(baseUrl + route, {
    method, signal: AbortSignal.timeout(timeoutMs),
    ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  }, method === "GET" ? 2 : 0);
  const data = await response.json();
  if (!response.ok) {
    const error = new Error(`${method} ${route} 返回 HTTP ${response.status}`);
    error.status = response.status;
    error.code = data.code;
    throw error;
  }
  return data;
}

export function launchKernel(cwd, configPath, options) {
  const env = options.dryRun ? localProcessEnv() : { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(NODE_OPTIONS|KEEL_(URL|RUN_ID|RUN_TOKEN|AGENT_ID)|GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY))$/i.test(key)) delete env[key];
  }
  const args = [];
  if (options.dryRun) args.push("--mock");
  if (options.trial) args.push("--trial");
  if (options.mockDeclineOffers) args.push("--mock-decline-offers");
  if (options.dryRun && options.mockNoSubmit) args.push(`--mock-no-submit=${options.mockNoSubmit}`);
  if (options.dryRun && options.mockBlockConflicts) args.push("--mock-block-conflicts");
  if (options.observeSubmit) args.push("--observe-submit");
  const child = fork(path.join(experimentsDir, "kernel-child.mjs"), args, {
    cwd, env: {
      ...env,
      KEEL_HOST: "127.0.0.1", KEEL_PORT: "0",
      KEEL_WORKSPACE_DIR: cwd, KEEL_AGENTS_CONFIG: configPath,
      KEEL_DB_PATH: path.join(path.dirname(configPath), "keel.sqlite"),
      KEEL_AUTO_WAKE: isFullAuto(options.condition) ? "1" : "0",
      KEEL_RUN_TIMEOUT_MS: String(options.timeoutMs),
    },
    execArgv: [], detached: process.platform !== "win32",
    stdio: process.env.KEEL_EXP_KERNEL_OUTPUT === "1" ? ["ignore", "inherit", "inherit", "ipc"] : ["ignore", "ignore", "ignore", "ipc"],
  });
  const exited = new Promise((resolve) => {
    child.once("error", () => resolve({ error: true }));
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  const callbackSubmits = new Set();
  child.on("message", (message) => {
    if (typeof message?.callbackSubmit === "string") callbackSubmits.add(message.callbackSubmit);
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
  return { pid: child.pid, ready, quiesce, stop, callbackSubmits };
}

export async function readEvents(api, events) {
  let cursor = events.at(-1)?.seq ?? 0;
  for (;;) {
    const { events: page } = await api("GET", `/api/events?afterSeq=${cursor}&limit=100`);
    if (page.length === 0) return;
    if (!(page.at(-1).seq > cursor)) throw new Error("活动记录分页游标没有前进");
    events.push(...page);
    cursor = page.at(-1).seq;
  }
}

export function activeRuns(events) {
  const runs = new Map();
  for (const { kind, actor, payload, refId } of events) {
    if (kind === "run.started" || kind === "run.queued") {
      runs.set(payload.runId, { agentId: actor, itemId: refId, purpose: payload.purpose });
    }
    if (kind === "run.finished" || kind === "run.cancelled") runs.delete(payload.runId);
  }
  return runs;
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

export async function exportRound({ api, child, events, out }) {
  await child.quiesce();
  await readEvents(api, events);
  for (const runId of activeRuns(events).keys()) {
    try {
      await api("POST", `${runPath(runId)}/cancel`, { actor: "experiment-cleanup" });
    } catch (error) {
      if (error.code !== "RUN_NOT_CANCELLABLE") throw error;
    }
  }
  for (let attempt = 0; attempt < 20; attempt++) {
    const { agents } = await api("GET", "/api/agents");
    if (agents.every((agent) => agent.status !== "running" && !agent.queueLength)) break;
    await pause(pollMs);
  }
  await readEvents(api, events);
  await writeJson(path.join(out, "events.json"), events);
  const runs = await exportRuns(api, events);
  await writeJson(path.join(out, "runs.json"), runs);
  const board = (await api("GET", "/api/board")).items;
  await writeJson(path.join(out, "board.json"), board);
  return { runs, board };
}

async function configure(api, options, profileBrief = "") {
  const swarm = isSwarm(options.condition);
  const exp2 = options.protocol === 2;
  await api("PATCH", "/api/budget", {
    maxCostUsd: options.dryRun ? null : options.budgetUsd,
    maxWallMs: options.timeoutMs,
  });
  const { autonomy } = await api("PATCH", "/api/config/autonomy", {
    enabled: swarm,
    defaultSelfClaim: swarm,
    defaultReview: swarm ? "peer" : "human",
    autoApproveSubtasks: isFullAuto(options.condition),
    secretaryBrainAgentId: ["C1", "C4"].includes(options.condition) ? secretaryId : null,
    conflictEscalation: isFullAuto(options.condition) ? [] : ["human"],
    preReviewCheck: exp2 && swarm,
    reviewerCostRank: exp2 ? reviewerCostRank : [],
    claimMode: options.condition === "C4" ? "bid" : "race",
    bidWindowMs: options.dryRun ? 3_000 : 60_000,
    maxOpenCardsPerMember: options.condition === "C4" ? 2 : 0,
    memberProfileBrief: options.condition === "C4" ? profileBrief : "",
  });
  return autonomy;
}

async function seed(api, tasks, options) {
  const ids = new Map();
  const swarm = isSwarm(options.condition);
  const communication = isFullAuto(options.condition)
    ? "可用 Keel 邮件、分歧和子任务与成员协作。"
    : "本条件只执行任务与审核，请勿主动发邮件或拆子任务。交叉审核有争议时按 Keel 流程升级。";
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
      summary: `${task.body}\n\n验收命令：${task.acceptanceCommand ?? task.acceptance}`,
      payload: {
        ...task.payload, keel, dependsOn,
        exp: { key: task.key, category: keel.tag ?? null, acceptance: task.acceptanceCommand ?? task.acceptance },
        ...(options.protocol === 2 ? { acceptanceCommand: task.acceptanceCommand ?? task.acceptance } : {}),
        autonomy: { selfClaim: false, review: swarm ? "peer" : "human" },
      },
    });
    ids.set(task.key, item.id);
  }
  return Object.fromEntries(ids);
}

export async function dispatchReadyTasks({ tasks, agentIds, idle, cursor, recommend, assign }) {
  for (const task of tasks) {
    if (idle.size === 0) break;
    let agentId;
    let source = "round-robin";
    if (recommend) {
      const recommendation = await recommend(task);
      const candidates = recommendation.candidates ?? [];
      if (candidates.some((candidate) => !agentIds.includes(candidate.agentId))) {
        throw new Error("成员推荐包含本轮成员名单之外的人选");
      }
      agentId = candidates.find((candidate) => idle.has(candidate.agentId))?.agentId;
      source = recommendation.source ?? "recommend";
    } else {
      for (let offset = 0; offset < agentIds.length; offset++) {
        const index = (cursor + offset) % agentIds.length;
        if (!idle.has(agentIds[index])) continue;
        agentId = agentIds[index];
        cursor = (index + 1) % agentIds.length;
        break;
      }
    }
    if (!agentId) continue;
    await assign(task, agentId, source);
    idle.delete(agentId);
  }
  return cursor;
}

export async function supervise({ api, quiesce, cwd, tasks, metadata, prices, log, events, actions, recovery, deadline }) {
  const { condition, agentIds, itemIds, stallMs, budgetUsd } = metadata;
  const swarm = isSwarm(condition);
  const assigned = new Set();
  const claimable = new Set();
  const metered = budgetUsd > 0 || prices !== undefined;
  const usageRuns = new Map();
  let usageSeq;
  let cursor = 0;
  let budgetReached = false;
  let lastEventAt = Date.now();
  let lastSeq;
  async function stopDispatch() {
    if (budgetReached) return;
    budgetReached = true;
    // Use the kernel's admission control to stop automatic peer reviews and offers during the drain.
    await api("PATCH", "/api/budget", { maxRuns: 0 });
    await quiesce();
    await log("预算耗尽，停止分配，等待已开始的运行");
  }

  async function checkBudget() {
    if (budgetReached) return true;
    await readEvents(api, events);
    const budget = await api("GET", "/api/budget");
    let costExceeded = false;
    if (metered) {
      const seq = events.at(-1)?.seq ?? 0;
      if (usageSeq !== seq) {
        const { runs } = await api("GET", `/api/runs?limit=${runsLimit}`);
        for (const run of runs) usageRuns.set(run.runId, run);
        usageSeq = seq;
      }
      costExceeded = summarizeRunCosts(events, usageRuns.values(), prices).knownCostUsd > budgetUsd;
    }
    if (costExceeded || budget.exhausted === true || events.some(({ kind }) => kind === "budget.exhausted")) {
      await stopDispatch();
    }
    return budgetReached;
  }

  async function guardDispatch() {
    if (Date.now() >= deadline) throw new DOMException("分配时限已到", "TimeoutError");
    if (await checkBudget()) throw Object.assign(new Error("实验预算耗尽"), { code: "BUDGET_EXHAUSTED" });
  }

  async function recover(byId) {
    trackUnsubmitted(events, recovery, actions);
    const active = [...activeRuns(events).values()];
    const busy = new Set(active.map(({ agentId }) => agentId));
    const idle = new Set(agentIds.filter((agentId) => !busy.has(agentId)));
    const activeItems = new Set(active.map(({ itemId }) => itemId));

    if (condition === "C2") {
      for (const divergence of byId.values()) {
        if (isOpenMergeConflict(divergence)) activeItems.add(divergence.payload.refItemId);
      }
    }
    await recoverSubmissions({ recovery, byId, activeItems, idle,
      assign: async (item, agentId, source, feedback) => {
        await guardDispatch();
        const key = item.payload.exp?.key ?? item.id;
        if (source === "transfer") {
          if (swarm && item.payload.autonomy?.selfClaim !== false) {
            await api("PATCH", itemPath(item.id), {
              actor: human, payload: { autonomy: { ...item.payload.autonomy, selfClaim: false } },
            });
          }
          await api("POST", `${itemPath(item.id)}/release`, { actor: human, nextState: "idle" });
        }
        const { runId } = await api("POST", `${itemPath(item.id)}/assign`, {
          agentId, skipReview: false, timeoutMs: Math.max(500, deadline - Date.now()),
          prompt: `${feedback}\n\n任务 [${item.id}] ${item.title}\n${item.summary}`,
        });
        actions.push({ kind: "assign", itemId: item.id, agentId, runId, source, previousAgentId: item.owner, feedback });
        await log(`${source === "retry" ? "补派" : "转派"} ${key} → ${agentId}`);
      },
    });
    return idle;
  }

  async function recoverConflicts(byId, idle) {
    await recoverMergeConflicts({
      condition, byId, events, actions, idle,
      assign: async (item, agentId, feedback) => {
        await guardDispatch();
        const { runId } = await api("POST", `${itemPath(item.id)}/assign`, {
          agentId, skipReview: false, timeoutMs: Math.max(500, deadline - Date.now()),
          prompt: `${feedback}\n\n任务 [${item.id}] ${item.title}\n${item.summary}`,
        });
        await log(`冲突重派 ${item.payload.exp?.key ?? item.id} → ${agentId}`);
        return runId;
      },
      decide: async (divergence, item) => {
        await guardDispatch();
        await api("POST", "/api/sovereign/decide", {
          divergenceId: divergence.id, actor: human, action: "adopt", chosenOptionId: mergeConflictOption,
          note: "原成员重新提交，实验验收通过，内核已合并到主线。",
        });
        await log(`冲突结案 ${item.payload.exp?.key ?? item.id} → 合并成功`);
      },
    });
  }
  for (;;) {
    await readEvents(api, events);
    if (budgetReached) {
      if (activeRuns(events).size === 0) return "budget_exhausted";
      await pause(pollMs);
      continue;
    }
    if (Date.now() >= deadline) return "timeout";
    if (await checkBudget()) continue;
    if (events.at(-1)?.seq !== lastSeq) {
      lastEventAt = Date.now();
      lastSeq = events.at(-1)?.seq;
    }
    const active = activeRuns(events);
    const { items } = await api("GET", "/api/board");
    const byId = new Map(items.map((item) => [item.id, item]));
    trackUnsubmitted(events, recovery, actions);
    const allResolved = tasks.every((task) => byId.get(itemIds[task.key])?.status === "resolved")
      && items.filter((item) => item.zone === "tasks").every((item) => item.status === "resolved")
      && !items.some((item) => swarm
        ? item.zone === "divergences" && item.status === "active" : isOpenMergeConflict(item))
      && !actions.some(({ source, divergenceId }) => source === "merge-conflict" && !hasConflictDecision(events, divergenceId));
    if (allResolved && active.size === 0) return "resolved";
    const ready = (task) => task.dependsOn.every((key) => byId.get(itemIds[key])?.status === "resolved");
    const pending = tasks.filter((task) => byId.get(itemIds[task.key])?.status !== "resolved");
    const claimableKeys = pending.filter((task) => {
      const item = byId.get(itemIds[task.key]);
      return !item?.owner && item?.status === "active" && item.payload.autonomy?.selfClaim;
    }).map(({ key }) => key);
    const reofferGrace = swarm && claimableKeys.length && Number.isFinite(metadata.autonomy?.swarmReofferMs)
      ? Math.max(metadata.autonomy.swarmReofferMs, metadata.autonomy.swarmCooldownMs ?? 0) + 5_000 : 0;
    if (Date.now() - lastEventAt >= Math.max(stallMs, reofferGrace)) {
      const last = events.at(-1);
      metadata.stall = {
        idleMs: Date.now() - lastEventAt,
        lastEvent: last ? { seq: last.seq, kind: last.kind } : null,
        activeRuns: [...active.keys()],
        claimable: claimableKeys,
        divergences: items.filter((item) => item.zone === "divergences" && item.status === "active")
          .map((item) => ({ id: item.id, reason: item.payload.reason ?? null,
            key: byId.get(item.payload.refItemId)?.payload.exp?.key ?? null })),
        pending: Object.fromEntries(pending.map(({ key }) => {
          const item = byId.get(itemIds[key]);
          return [key, item?.ownerState ?? item?.status ?? "missing"];
        })),
      };
      await log(`活动记录停滞 ${JSON.stringify(metadata.stall)}`);
      return "stalled";
    }
    try {
      if (swarm) {
        const idle = await recover(byId);
        await recoverConflicts(byId, idle);
        for (const task of tasks) {
          const id = itemIds[task.key];
          if (claimable.has(id) || !ready(task) || byId.get(id)?.status !== "active") continue;
          await guardDispatch();
          await api("PATCH", itemPath(id), { actor: "experiment-harness", payload: { autonomy: { selfClaim: true, review: "peer" } } });
          claimable.add(id);
        }
        for (const item of items) {
          if (item.zone !== "divergences" || item.status !== "active"
              || isOpenMergeConflict(item)) continue;
          const first = item.payload.options?.[0];
          if (!first?.id) throw new Error("升级分歧缺少可选方案");
          const reviewTask = metadata.protocol === 2 && item.payload.reason === "peer_review_escalated"
            ? tasks.find((task) => itemIds[task.key] === item.payload.refItemId) : undefined;
          let chosen = first.id;
          let note = "实验按预先约定采纳第一个选项。";
          if (reviewTask) {
            const workspace = acceptanceWorkspace(cwd, events, item.payload.refItemId);
            const { passed } = await runAcceptance(reviewTask, workspace);
            chosen = passed ? "opt-accept" : "opt-revise";
            note = passed ? "模拟用户先跑验收，通过，采纳当前提交。" : "模拟用户先跑验收，未通过，按审核意见修改。";
          }
          await guardDispatch();
          await api("POST", "/api/sovereign/decide", {
            divergenceId: item.id, actor: human, action: "adopt", chosenOptionId: chosen, note,
          });
          await log(`分歧 ${item.id} 已选方案 ${chosen}`);
        }
      } else {
        for (const task of pending) {
          const id = itemIds[task.key];
          if (byId.get(id)?.ownerState !== "reviewing") continue;
          await readEvents(api, events);
          const result = await runAcceptance(task, acceptanceWorkspace(cwd, events, id),
            Math.min(60_000, deadline - Date.now()));
          if (Date.now() >= deadline) return "timeout";
          const verdict = result.passed ? "approve" : "changes";
          await guardDispatch();
          try {
            const { item } = await api("POST", `${itemPath(id)}/review`, {
              actor: human, verdict, version: byId.get(id)?.payload?.lastSubmission?.version,
              comment: result.passed ? "自动验收通过" : tailFeedback(result.output || "验收失败或超时"),
            });
            byId.set(id, item);
            await log(`审核 ${task.key} → ${verdict}`);
          } catch (error) {
            if (error.code !== "WORKTREE_CONFLICT") throw error;
            actions.push({ kind: "review_conflict", itemId: id });
            await log(`审核 ${task.key} → 合并冲突，保留副本待处理`);
          }
        }
        await readEvents(api, events);
        const idle = await recover(byId);
        await recoverConflicts(byId, idle);
        cursor = await dispatchReadyTasks({
          tasks: tasks.filter((task) => !assigned.has(task.key) && ready(task)), agentIds, idle, cursor,
          recommend: condition === "C1" ? async (task) => {
            await guardDispatch();
            if (deadline - Date.now() < 2_000) throw new DOMException("推荐时限已到", "TimeoutError");
            await api("PATCH", "/api/config/autonomy", {
              secretaryBrainTimeoutMs: Math.min(60_000, deadline - Date.now() - 1500),
            });
            return api("GET", `${itemPath(itemIds[task.key])}/recommend`, undefined,
              Math.min(65_000, Math.max(1, deadline - Date.now())));
          } : undefined,
          assign: async (task, agentId, source) => {
            await guardDispatch();
            const id = itemIds[task.key];
            const { runId } = await api("POST", `${itemPath(id)}/assign`, {
              agentId, skipReview: false, timeoutMs: Math.max(500, deadline - Date.now()),
            });
            assigned.add(task.key);
            actions.push({ kind: "assign", itemId: id, agentId, runId, source });
            await log(`分配 ${task.key} → ${agentId}`);
          },
        });
      }
    } catch (error) {
      if (error.code === "BUDGET_EXHAUSTED") {
        await stopDispatch();
        continue;
      }
      if (error.name === "TimeoutError" && deadline - Date.now() < 2_000) return "timeout";
      throw error;
    }
    await pause(pollMs);
  }
}

export async function runExperiment({ pricesFile = process.env.KEEL_EXP_PRICES, ...options }) {
  const prices = pricesFile === undefined ? undefined : await loadPrices(pricesFile);
  const projectDir = path.join(experimentsDir, "projects", options.project);
  const tasks = sortTasks(await readJson(path.join(projectDir, "tasks.json"))).map(publicTask);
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
  const agents = await loadExperimentAgents({ ...options, secretary: ["C1", "C4"].includes(options.condition) });
  await writeAgents(configPath, agents);
  const modelConfigs = await readModelConfigs(agents);
  await writeJson(path.join(out, "tasks.json"), tasks);
  if (prices) await writeJson(path.join(out, "prices.json"), prices);
  const startedAt = new Date();
  const deadline = startedAt.getTime() + options.timeoutMs;
  const metadata = { stallMs: 120_000, ...options, ...initial, pricingEnabled: Boolean(prices),
    startedAt: startedAt.toISOString(), itemIds: {}, modelConfigs };
  const events = [];
  const actions = [];
  const recovery = { offset: 0, missed: new Map(), pending: new Map() };
  if (!options.dryRun) warnMissingClaudeConfig(options.agentIds);
  printModelConfigs(agents.map(({ id }) => id), modelConfigs, options.dryRun);
  const child = launchKernel(cwd, configPath, options);
  metadata.kernelPid = child.pid;
  console.log(`实验运行目录 ${cwd}`);
  let api;
  let failure;
  let exportedRuns = [];
  try {
    const address = await child.ready();
    api = address.api;
    metadata.kernelPort = address.port;
    await api("GET", "/api/health");
    await log(`内核已启动，PID ${child.pid}，端口 ${address.port}`);
    const profileFile = path.join(path.dirname(cwd), "profiles", "profiles.json");
    const profileBrief = options.condition === "C4" && existsSync(profileFile)
      ? formatProfileBrief(await readJson(profileFile)) : "";
    metadata.profileBrief = profileBrief;
    metadata.autonomy = await configure(api, options, profileBrief);
    metadata.itemIds = await seed(api, tasks, options);
    metadata.outcome = await supervise({ api, quiesce: child.quiesce, cwd, tasks, metadata, prices,
      log, events, actions, recovery, deadline });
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
        ({ runs: exportedRuns } = await exportRound({ api, child, events, out }));
        trackUnsubmitted(events, recovery, actions);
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
      if (!options.dryRun) metadata.runModelEvidence = await readRunModelEvidence(metadata, { events, runs: exportedRuns });
      await writeJson(path.join(out, "actions.json"), actions);
      await writeJson(path.join(out, "run.json"), metadata);
      await log(`结束状态 ${metadata.outcome}，内核退出已确认 ${Boolean(metadata.shutdown)}`);
    }
  }
  if (api && !failure) {
    await analyze(cwd);
    // Real rounds feed the long-lived member profiles (mock rounds never do).
    if (!options.dryRun) {
      const profile = await buildProfiles(path.dirname(cwd), { prices });
      console.log(`成员画像已更新（${profile.rounds.length} 个真实轮次）`);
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
      const options = optionsFromArgs(process.argv.slice(2));
      const { cwd } = await runExperiment(options);
      if (options.dryRun && !options.keepDryRun) {
        // Mock rounds only validate the flow: print the report, then remove the run dir and its worktrees.
        // Failed rounds throw above and keep their directory for debugging.
        console.log(await readFile(path.join(cwd, "out", "report.md"), "utf8"));
        await rm(cwd, { recursive: true, force: true });
        await rm(`${cwd}-worktrees`, { recursive: true, force: true });
        console.log("模拟轮目录已清理（加 --keep-dry-run 可保留）");
      }
    } catch (error) {
      console.error(error.code === "ERR_PARSE_ARGS_UNKNOWN_OPTION" ? usage : error.message);
      process.exitCode = 1;
    }
  }
}
