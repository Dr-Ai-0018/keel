import path from "node:path";
import { writeFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { experimentsDir, human, isMain, readJson, writeJson } from "./common.mjs";
import { secretaryId } from "./members.mjs";
import { mergeConflictOption } from "./merge-conflicts.mjs";
import { actualModelLabel, modelRows, modelWarning, readRunModelEvidence } from "./models.mjs";
import { loadPrices, summarizeRunCosts } from "./usage.mjs";
import { gradeTask, mergedCommitFiles, scopeMetrics } from "./grading.mjs";

const ratio = (numerator, denominator) => denominator ? numerator / denominator : null;
const itemRef = (event) => event.payload.itemId ?? event.refId;
const divisionTrials = 10_000;
const divisionSeed = 42;

export function divisionIndex(claims) {
  const types = Map.groupBy(claims.filter(({ type }) => type), ({ type }) => type);
  const typed = [...types.keys()].sort().flatMap((type) => types.get(type));
  const pairs = [];
  for (let i = 0; i < typed.length; i++) {
    for (let j = i + 1; j < typed.length && typed[j].type === typed[i].type; j++) pairs.push([i, j]);
  }
  const sameTypePairs = pairs.length;
  if (!sameTypePairs) return { sameMemberPairs: 0, sameTypePairs, observed: null, randomExpected: null };

  const matches = (owners) => pairs.reduce((sum, [i, j]) => sum + Number(owners[i] === owners[j]), 0);
  const owners = typed.map(({ agentId }) => agentId);
  const sameMemberPairs = matches(owners);
  const labels = [...owners].sort();
  let state = divisionSeed;
  let shuffledMatches = 0;
  for (let trial = 0; trial < divisionTrials; trial++) {
    const shuffled = [...labels];
    for (let i = shuffled.length - 1; i > 0; i--) {
      state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
      const j = Math.floor(state / 0x100000000 * (i + 1));
      [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
    }
    shuffledMatches += matches(shuffled);
  }
  return {
    sameMemberPairs, sameTypePairs,
    observed: sameMemberPairs / sameTypePairs,
    randomExpected: shuffledMatches / (sameTypePairs * divisionTrials),
  };
}

function worktreeMetrics(events, members) {
  const owners = new Map();
  const files = new Map();
  const merges = [];
  let conflicts = 0;
  let worktreeObserved = false;
  let filesComplete = true;
  let crossMemberFileEdits = 0;
  for (const event of events) {
    const { kind, actor, payload } = event;
    const id = itemRef(event);
    if (kind === "owner.claimed") owners.set(id, payload.owner ?? actor);
    if (kind === "worktree.created" || kind === "worktree.conflict" || kind === "worktree.merged") worktreeObserved = true;
    if (kind === "worktree.conflict") conflicts++;
    if (kind !== "worktree.merged") continue;
    const author = payload.agentId ?? owners.get(id);
    merges.push({ ...event, author });
    if (!Array.isArray(payload.filesChanged) || (!members.has(author) && payload.filesChanged.length)) {
      filesComplete = false;
      continue;
    }
    for (const file of new Set(payload.filesChanged)) {
      const previous = files.get(file) ?? new Set();
      if ([...previous].some((member) => member !== author)) crossMemberFileEdits++;
      previous.add(author);
      files.set(file, previous);
    }
  }
  return {
    worktreeConflicts: worktreeObserved ? conflicts : null,
    crossMemberFileEdits: worktreeObserved && filesComplete ? crossMemberFileEdits : null,
    merges,
  };
}

function mailEffect(mail, merges) {
  if (!mail.length) return { changed: null, total: 0, rate: null };
  const writes = merges.filter((merge) => merge.payload.filesChanged?.length);
  if (!writes.length || writes.some((merge) => !Array.isArray(merge.payload.causedByMailSeqs))) {
    return { changed: null, total: mail.length, rate: null };
  }
  const changed = mail.filter((event) => writes.some((merge) =>
    merge.seq > event.seq && merge.author === event.payload.to && merge.payload.causedByMailSeqs.includes(event.seq))).length;
  return { changed, total: mail.length, rate: ratio(changed, mail.length) };
}

function divergenceMetrics(events, members) {
  const opened = new Set();
  const escalated = new Set();
  const memberResolved = new Set();
  let resolutionObserved = false;
  for (const event of events) {
    if (event.kind === "divergence.opened") opened.add(event.refId);
    if ((event.kind === "sovereign.decided" && event.actor === human)
        || (event.kind === "item.amended" && ["peer-review:escalate", "conflict:escalated_to_human"].includes(event.payload.reason))
        || (event.kind === "divergence.resolved" && event.payload.resolutionPath === "human")) escalated.add(event.refId);
    if (event.kind === "divergence.resolved"
        || (event.kind === "item.amended" && ["conflict:auto_wake_owner", "conflict:no_escalation",
          "conflict:escalated_to_human"].includes(event.payload.reason))) resolutionObserved = true;
    if (event.kind === "divergence.resolved" && event.payload.resolutionPath !== "human"
        && members.has(event.payload.decidedBy ?? event.actor)) {
      memberResolved.add(event.refId);
    }
  }
  const resolved = [...memberResolved].filter((id) => opened.has(id) && !escalated.has(id)).length;
  return { resolved: resolutionObserved ? resolved : null, total: opened.size,
    rate: resolutionObserved ? ratio(resolved, opened.size) : null };
}

function peakTaskConcurrency(events) {
  const running = new Set();
  let peak = 0;
  for (const { kind, payload } of events) {
    if (kind === "run.started" && payload.purpose === "task") {
      running.add(payload.runId);
      peak = Math.max(peak, running.size);
    }
    if (kind === "run.finished" || kind === "run.cancelled") running.delete(payload.runId);
  }
  return peak;
}

export function calculateMetrics({ metadata, tasks, events, runs, board, actions, acceptance, prices }) {
  const members = new Set(metadata.agentIds);
  const allAgents = [...members, ...(metadata.condition === "C1" ? [secretaryId] : [])];
  const seedTypes = new Map(tasks.map((task) => [metadata.itemIds[task.key], task.taskType ?? task.type]));
  const seen = new Set();
  const claims = [];
  for (const event of events) {
    const id = itemRef(event);
    const member = event.payload.owner ?? event.actor;
    const type = seedTypes.get(id);
    if (event.kind !== "owner.claimed" || !members.has(member) || !type || seen.has(id)) continue;
    seen.add(id);
    claims.push({ agentId: member, type });
  }
  const { merges, ...worktree } = worktreeMetrics(events, members);
  const subtasks = new Set(events
    .filter((event) => event.kind === "keel.node.set" && event.payload.before === null && event.payload.after?.parentId)
    .map((event) => itemRef(event)));
  const memberMail = events.filter((event) => event.kind === "mail.sent"
    && members.has(event.payload.from ?? event.actor) && members.has(event.payload.to));
  const reviewEvents = events.filter((event) => event.kind === "item.reviewed");
  const rejections = reviewEvents.filter((event) => event.payload.verdict === "changes");
  const pendingRuns = events.some((event) => event.kind === "swarm.offered" || (event.kind === "owner.claimed" && event.payload.self));
  const contested = events.filter((event) => event.kind === "claim.contested").length;
  const conflictAttempts = actions.filter(({ kind, source }) => kind === "assign" && source === "merge-conflict");
  const conflictDecisions = new Set(events.filter(({ kind, actor, payload }) =>
    kind === "sovereign.decided" && actor === human && payload.chosenOptionId === mergeConflictOption)
    .map(({ refId }) => refId));
  const interventions = {
    assignments: actions.filter((action) => action.kind === "assign").length,
    reviews: reviewEvents.filter((event) => (event.payload.by ?? event.actor) === human && !event.payload.auto).length
      + actions.filter(({ kind }) => kind === "review_conflict").length,
    decisions: events.filter((event) => event.kind === "sovereign.decided" && event.actor === human).length,
    budget: Number(metadata.outcome === "budget_exhausted" || events.some((event) => event.kind === "budget.exhausted")),
  };
  const resolved = new Set(board.filter((item) => item.zone === "tasks" && item.status === "resolved").map((item) => item.id));
  const seeded = [...seedTypes.keys()].filter((id) => resolved.has(id)).length;
  return {
    condition: metadata.condition, rep: metadata.rep, dryRun: metadata.dryRun, outcome: metadata.outcome,
    agentIds: metadata.agentIds, stall: metadata.stall ?? null, mockDeclineOffers: metadata.mockDeclineOffers,
    models: modelRows(allAgents, { ...metadata.modelConfigs, ...metadata.runModelEvidence }, events),
    offers: events.filter(({ kind }) => kind === "swarm.offered").length,
    peerRuns: runs.filter(({ purpose }) => purpose === "review").length,
    recommendations: Object.fromEntries(["llm", "rule"].map((source) => [source,
      events.filter((event) => event.kind === "secretary.recommended" && event.payload.source === source).length])),
    completedCards: resolved.size, completedSeedCards: seeded, seedCards: tasks.length,
    durationMs: Date.parse(metadata.finishedAt) - Date.parse(metadata.startedAt),
    peakTaskConcurrency: peakTaskConcurrency(events),
    ...summarizeRunCosts(events, runs, prices, allAgents),
    unsubmittedCount: new Set([
      ...runs.filter(({ state }) => state === "unsubmitted").map(({ runId }) => runId),
      ...actions.filter(({ kind }) => kind === "unsubmitted").map(({ runId }) => runId),
    ]).size,
    failedRunCount: new Set(actions.filter(({ kind }) => kind === "failed").map(({ runId }) => runId)).size,
    transferCount: actions.filter(({ kind, source }) => kind === "assign" && source === "transfer").length,
    mergeConflictRetries: conflictAttempts.length,
    mergeConflictRecovered: conflictAttempts.filter(({ divergenceId }) => conflictDecisions.has(divergenceId)).length,
    rejectionCount: rejections.length,
    reworkCount: rejections.filter((event) => !event.payload.escalated).length,
    acceptancePassed: acceptance.every((result) => result.passed),
    acceptance,
    publicPassedHiddenFailed: acceptance.filter((entry) => entry.publicPassed && entry.hiddenPassed === false).length,
    outOfScope: scopeMetrics(tasks, events, metadata.itemIds, metadata.agentIds),
    userInterventions: Object.values(interventions).reduce((sum, count) => sum + count, 0),
    interventions,
    claimContested: contested || pendingRuns ? contested : null,
    ...worktree,
    divisionIndex: divisionIndex(claims),
    spontaneousSubtasks: events.filter((event) => event.kind === "item.created" && event.payload.zone === "tasks"
      && members.has(event.actor) && subtasks.has(event.refId) && !seedTypes.has(event.refId)).length,
    spontaneousMail: memberMail.length,
    effectiveMail: mailEffect(memberMail, merges),
    memberResolvedDivergences: divergenceMetrics(events, members),
  };
}

function percentage(value) {
  return value === null ? "无样本" : `${(value * 100).toFixed(1)}%`;
}

export function formatReport(results) {
  const label = (m) => `${m.condition} r${m.rep}${m.dryRun ? (m.mockDeclineOffers ? "（mock 全拒领）" : "（mock）") : ""}`;
  const warnings = results.map((m) => modelWarning(m.models, `${label(m)} · `)).filter(Boolean);
  const report = [
    "# Keel EXP 实验报告", "",
    ...(warnings.length ? [...warnings, ""] : []),
    "| 轮次 | 结果 | 完成卡（种子／总计） | 耗时 | Token | 上报 + 估算（USD，覆盖） | 退回／返工 | 未提交／运行失败 | 转派次数 | 最终验收 | 用户出场 |",
    "| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: |",
  ];
  const outcome = { resolved: "已完成", budget_exhausted: "预算耗尽", timeout: "超时", stalled: "活动记录停滞", error: "异常" };
  const value = (metric) => metric ?? "内核未提供";
  const cost = (metric) => metric ?? "—";
  for (const m of results) {
    const fees = `${cost(m.reportedCostUsd)} + ${cost(m.estimatedCostUsd)}（${m.coverage.costUsd}/${m.coverage.runs}）`;
    report.push(`| ${label(m)} | ${outcome[m.outcome]} | ${m.completedSeedCards}/${m.seedCards} ／ ${m.completedCards} | ${(m.durationMs / 1000).toFixed(2)} 秒 | ${value(m.tokens)} | ${fees} | ${value(m.rejectionCount)}／${m.reworkCount} | ${m.unsubmittedCount}／${m.failedRunCount ?? 0} | ${m.transferCount} | ${m.acceptancePassed ? "通过" : "失败"} | ${m.userInterventions} |`);
  }
  report.push("", "| 轮次 | 认领抢锁 | 合并冲突 | 人工重派／结案 | 同文件跨成员改动 | 分工（按类型，实测／随机） | 自发子任务 | 自发邮件 | 有效邮件 | 成员自行解决分歧 |",
    "| --- | ---: | ---: | ---: | ---: | --- | ---: | ---: | --- | --- |");
  for (const m of results) {
    const d = m.divisionIndex;
    const mail = m.effectiveMail.total === 0 ? "无样本" : m.effectiveMail.rate === null
      ? "内核未提供" : percentage(m.effectiveMail.rate);
    const divergence = m.memberResolvedDivergences.total === 0 ? "无样本" : m.memberResolvedDivergences.rate === null
      ? "内核未提供" : percentage(m.memberResolvedDivergences.rate);
    report.push(`| ${label(m)} | ${value(m.claimContested)} | ${value(m.worktreeConflicts)} | ${m.mergeConflictRetries} ／ ${m.mergeConflictRecovered} | ${value(m.crossMemberFileEdits)} | ${percentage(d.observed)} ／ ${percentage(d.randomExpected)} | ${m.spontaneousSubtasks} | ${m.spontaneousMail} | ${mail} | ${divergence} |`);
  }
  report.push("", "| 轮次 | 成员 | 预期模型 | 实际模型 |", "| --- | --- | --- | --- |");
  for (const m of results) {
    for (const row of m.models) report.push(`| ${label(m)} | ${row.id} | ${row.expected} | ${actualModelLabel(row)} |`);
  }
  report.push("", "| 轮次 | 成员 | 已计 Token | 上报 USD | 估算 USD | 已知合计 USD | 费用覆盖 | 无价格 |",
    "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |");
  for (const m of results) {
    for (const member of m.memberUsage) {
      const { agentId, observedTokens, reportedCostUsd, estimatedCostUsd, knownCostUsd, coverage } = member;
      const total = coverage.costUsd > 0 ? knownCostUsd : null;
      report.push(`| ${label(m)} | ${agentId} | ${value(observedTokens)} | ${cost(reportedCostUsd)} | ${cost(estimatedCostUsd)} | ${cost(total)} | ${coverage.costUsd}/${coverage.runs} | ${coverage.noPrice} |`);
    }
  }
  report.push("");
  for (const m of results) {
    const { assignments, reviews, decisions, budget } = m.interventions;
    const { runs, tokens, costUsd } = m.coverage;
    const checks = m.acceptance.filter((entry) => entry.passed).length;
    report.push(`- ${label(m)} · 最终验收 ${checks}/${m.acceptance.length}。用户发送指令 ${assignments}、审核 ${reviews}、决策 ${decisions}、预算提醒 ${budget} 次。Token 与费用覆盖分别为 ${tokens}/${runs}、${costUsd}/${runs} 次运行。`);
    report.push(`- ${label(m)} · 同时运行的任务峰值 ${m.peakTaskConcurrency}，主动认领邀请 ${m.offers} 次，交叉审核运行 ${m.peerRuns} 次，成员推荐 LLM ${m.recommendations.llm} 次、规则 ${m.recommendations.rule} 次。`);
    if (m.stall) {
      const { lastEvent, idleMs, activeRuns, claimable, pending, divergences = [] } = m.stall;
      report.push(`- ${label(m)} · 静默 ${(idleMs / 1000).toFixed(1)} 秒，最后事件 #${lastEvent?.seq ?? "—"} ${lastEvent?.kind ?? "—"}；活跃运行：${activeRuns.join("、") || "无"}；可领未领：${claimable.join("、") || "无"}；未完成：${Object.entries(pending).map(([key, state]) => `${key}=${state}`).join("、") || "无"}。`);
      if (divergences.length) report.push(`- ${label(m)} · 待处理分歧：${divergences.map(({ id, reason, key }) => `${key ?? id}（${reason ?? "未标注原因"}）`).join("、")}。`);
    }
  }
  if (results.some((m) => m.dryRun)) report.push("", "Mock 轮用于验证实验流程，分工数值由分配表或测试桩产生。");
  for (const metrics of results) {
    report.push("", `### ${label(metrics)} 验收明细`, "", "| 任务 | 公开验收 | 隐藏验收 |", "| --- | --- | --- |");
    for (const entry of metrics.acceptance) {
      report.push(`| ${entry.key} | ${(entry.publicPassed ?? entry.passed) ? "通过" : "失败"} | ${entry.hiddenPassed == null ? "未配置" : entry.hiddenPassed ? "通过" : "失败"} |`);
    }
    report.push("", `公开过但隐藏不过：${metrics.publicPassedHiddenFailed ?? 0}。`, "",
      "| 成员 | 越界修改（提交数） | 已检查提交 | 缺证据合入 |", "| --- | ---: | ---: | ---: |");
    for (const [agent, counts] of Object.entries(metrics.outOfScope ?? {})) {
      report.push(`| ${agent} | ${counts.violations} | ${counts.checkedCommits} | ${counts.unknownMerges} |`);
    }
  }
  return report.join("\n") + "\n";
}

export async function withLegacyTaskTypes(project, tasks) {
  if (project !== "ledgerlite" || tasks.every((task) => task.type !== undefined)) return tasks;
  const template = await readJson(new URL("./projects/ledgerlite/tasks.json", import.meta.url));
  const byKey = new Map(template.map((task) => [task.key, task]));
  return tasks.map((task) => {
    const current = byKey.get(task.key);
    if (task.type !== undefined || !current) return task;
    const { type, ...original } = current;
    return isDeepStrictEqual(task, original) ? { ...task, type } : task;
  });
}

async function runAcceptanceResults(dir, project, tasks) {
  let saved;
  try {
    saved = await readJson(path.join(dir, "out", "metrics.json"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    if (!/^[\w-]+$/.test(project)) throw new Error("无效的实验项目");
    const acceptance = [];
    for (const task of tasks) {
      acceptance.push(await gradeTask(task, dir, path.join(experimentsDir, "projects", project)));
    }
    return acceptance;
  }
  const results = saved?.acceptance;
  if (!Array.isArray(results) || results.length !== tasks.length || tasks.some((task, i) => {
    const result = results[i];
    return result?.key !== task.key || typeof result.passed !== "boolean"
      || result.command !== (task.acceptanceCommand ?? task.acceptance)
      || (result.hiddenCommand ?? null) !== (task.hiddenCheck ?? null)
      || (task.hiddenCheck && (typeof result.publicPassed !== "boolean" || typeof result.hiddenPassed !== "boolean"));
  })) throw new Error("已保存的验收结果不完整或与该轮任务不符");
  return results;
}

export async function analyze(dir) {
  const out = path.join(dir, "out");
  const [metadata, tasks, events, runs, board, actions] = await Promise.all(
    ["run", "tasks", "events", "runs", "board", "actions"].map((name) => readJson(path.join(out, `${name}.json`))),
  );
  metadata.runModelEvidence = await readRunModelEvidence(metadata, { events, runs });
  const prices = metadata.pricingEnabled ? await loadPrices(path.join(out, "prices.json")) : undefined;
  const acceptance = await runAcceptanceResults(dir, metadata.project, tasks);
  const typedTasks = await withLegacyTaskTypes(metadata.project, tasks);
  const metrics = calculateMetrics({ metadata, tasks: typedTasks, events: mergedCommitFiles(dir, events), runs, board, actions, acceptance, prices });
  await writeJson(path.join(out, "metrics.json"), metrics);
  await writeFile(path.join(out, "report.md"), formatReport([metrics]), "utf8");
  return metrics;
}

if (isMain(import.meta.url)) {
  try {
    const dirs = process.argv.slice(2);
    if (!dirs.length || dirs.includes("--help")) {
      console.log("node experiments/metrics.mjs <运行目录> [更多运行目录]");
    } else {
      const results = [];
      for (const dir of dirs) results.push(await analyze(path.resolve(dir)));
      if (results.length > 1) {
        const out = path.join(path.resolve(dirs[0]), "out");
        await writeJson(path.join(out, "metrics-all.json"), results);
        await writeFile(path.join(out, "report-all.md"), formatReport(results), "utf8");
      }
      console.log(formatReport(results));
    }
  } catch (error) {
    console.error(`生成报告失败（${error.code ?? error.name}）。请检查运行目录的 out/ 导出文件及验收脚本。`);
    process.exitCode = 1;
  }
}
