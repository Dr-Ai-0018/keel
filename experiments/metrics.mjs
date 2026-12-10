import path from "node:path";
import { writeFile } from "node:fs/promises";
import { human, isMain, readJson, runAcceptance, writeJson } from "./common.mjs";
import { memberModels, secretaryId } from "./members.mjs";

const ratio = (numerator, denominator) => denominator ? numerator / denominator : null;
const itemRef = (event) => event.payload.itemId ?? event.refId;
const number = (value) => typeof value === "number" && Number.isFinite(value);

export function divisionIndex(claims) {
  const counts = new Map();
  let sameCategoryPairs = 0;
  let sameMemberPairs = 0;
  for (const [index, claim] of claims.entries()) {
    if (!claim.category) continue;
    counts.set(claim.agentId, (counts.get(claim.agentId) ?? 0) + 1);
    const previous = claims[index - 1];
    if (previous?.category !== claim.category) continue;
    sameCategoryPairs++;
    if (previous.agentId === claim.agentId) sameMemberPairs++;
  }
  const count = [...counts.values()].reduce((sum, value) => sum + value, 0);
  const randomMatches = [...counts.values()].reduce((sum, value) => sum + value * (value - 1), 0);
  return {
    sameMemberPairs,
    sameCategoryPairs,
    observed: ratio(sameMemberPairs, sameCategoryPairs),
    randomExpected: sameCategoryPairs ? ratio(randomMatches, count * (count - 1)) : null,
  };
}

function usageTotals(events, runs) {
  const observed = new Map();
  for (const run of runs) {
    if (run.usage || ["finished", "failed", "unsubmitted"].includes(run.state)) observed.set(run.runId, run.usage ?? {});
  }
  for (const event of events) {
    if (event.kind !== "run.started" && event.kind !== "run.finished") continue;
    const { runId, usage } = event.payload;
    if (runId) observed.set(runId, { ...observed.get(runId), ...usage });
  }
  const details = [...observed.values()];
  const tokenRows = details.filter((usage) => number(usage.inputTokens) && number(usage.outputTokens));
  const costRows = details.filter((usage) => number(usage.totalCostUsd));
  const tokenSum = tokenRows.reduce((sum, usage) => sum + usage.inputTokens + usage.outputTokens
    + (usage.inputTokensIncludesCache === true ? 0 : (usage.cachedInputTokens ?? 0))
    + (usage.cacheCreationTokens ?? 0), 0);
  const costSum = costRows.reduce((sum, usage) => sum + usage.totalCostUsd, 0);
  return {
    tokens: tokenRows.length === details.length ? tokenSum : null,
    costUsd: costRows.length === details.length ? Number(costSum.toFixed(8)) : null,
    coverage: { runs: details.length, tokens: tokenRows.length, costUsd: costRows.length },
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
  for (const event of events) {
    if (event.kind === "divergence.opened") opened.add(event.refId);
    if ((event.kind === "sovereign.decided" && event.actor === human)
        || (event.kind === "item.amended" && event.payload.reason === "peer-review:escalate")) escalated.add(event.refId);
    if (event.kind === "divergence.resolved" && members.has(event.payload.decidedBy ?? event.actor)) {
      memberResolved.add(event.refId);
    }
  }
  const resolved = [...memberResolved].filter((id) => opened.has(id) && !escalated.has(id)).length;
  return { resolved: memberResolved.size ? resolved : null, total: opened.size,
    rate: memberResolved.size ? ratio(resolved, opened.size) : null };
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

export function calculateMetrics({ metadata, tasks, events, runs, board, actions, acceptance }) {
  const members = new Set(metadata.agentIds);
  const categories = new Map(tasks.map((task) => [metadata.itemIds[task.key], task.payload?.keel?.tag]));
  const seen = new Set();
  const claims = [];
  for (const event of events) {
    const id = itemRef(event);
    const member = event.payload.owner ?? event.actor;
    if (event.kind !== "owner.claimed" || !members.has(member) || seen.has(id)) continue;
    seen.add(id);
    claims.push({ agentId: member, category: categories.get(id) ?? null });
  }
  const { merges, ...worktree } = worktreeMetrics(events, members);
  const subtasks = new Set(events
    .filter((event) => event.kind === "keel.node.set" && event.payload.before === null && event.payload.after?.parentId)
    .map((event) => itemRef(event)));
  const memberMail = events.filter((event) => event.kind === "mail.sent"
    && members.has(event.payload.from ?? event.actor) && members.has(event.payload.to));
  const reviewEvents = events.filter((event) => event.kind === "item.reviewed");
  const pendingRuns = events.some((event) => event.kind === "swarm.offered" || (event.kind === "owner.claimed" && event.payload.self));
  const contested = events.filter((event) => event.kind === "claim.contested").length;
  const interventions = {
    assignments: actions.filter((action) => action.kind === "assign").length,
    reviews: reviewEvents.filter((event) => (event.payload.by ?? event.actor) === human && !event.payload.auto).length
      + actions.filter(({ kind }) => kind === "review_conflict").length,
    decisions: events.filter((event) => event.kind === "sovereign.decided" && event.actor === human).length,
    budget: Number(metadata.outcome === "budget_exhausted" || events.some((event) => event.kind === "budget.exhausted")),
  };
  const resolved = new Set(board.filter((item) => item.zone === "tasks" && item.status === "resolved").map((item) => item.id));
  const seeded = [...categories.keys()].filter((id) => resolved.has(id)).length;
  return {
    condition: metadata.condition, rep: metadata.rep, dryRun: metadata.dryRun, outcome: metadata.outcome,
    agentIds: metadata.agentIds, stall: metadata.stall ?? null, mockDeclineOffers: metadata.mockDeclineOffers,
    offers: events.filter(({ kind }) => kind === "swarm.offered").length,
    peerRuns: runs.filter(({ purpose }) => purpose === "review").length,
    recommendations: Object.fromEntries(["llm", "rule"].map((source) => [source,
      events.filter((event) => event.kind === "secretary.recommended" && event.payload.source === source).length])),
    completedCards: resolved.size, completedSeedCards: seeded, seedCards: tasks.length,
    durationMs: Date.parse(metadata.finishedAt) - Date.parse(metadata.startedAt),
    peakTaskConcurrency: peakTaskConcurrency(events),
    ...usageTotals(events, runs),
    unsubmittedCount: new Set([
      ...runs.filter(({ state }) => state === "unsubmitted").map(({ runId }) => runId),
      ...actions.filter(({ kind }) => kind === "unsubmitted").map(({ runId }) => runId),
    ]).size,
    transferCount: actions.filter(({ kind, source }) => kind === "assign" && source === "transfer").length,
    reworkCount: reviewEvents.filter((event) => event.payload.verdict === "changes").length
      + events.filter((event) => event.kind === "item.amended" && event.payload.reason === "peer-review:rejection-threshold").length,
    acceptancePassed: acceptance.every((result) => result.passed),
    acceptance,
    userInterventions: Object.values(interventions).reduce((sum, count) => sum + count, 0),
    interventions,
    claimContested: contested || pendingRuns ? contested : null,
    ...worktree,
    divisionIndex: divisionIndex(claims),
    spontaneousSubtasks: events.filter((event) => event.kind === "item.created" && event.payload.zone === "tasks"
      && members.has(event.actor) && subtasks.has(event.refId) && !categories.has(event.refId)).length,
    spontaneousMail: memberMail.length,
    effectiveMail: mailEffect(memberMail, merges),
    memberResolvedDivergences: divergenceMetrics(events, members),
  };
}

function percentage(value) {
  return value === null ? "无样本" : `${(value * 100).toFixed(1)}%`;
}

export function formatReport(results) {
  const report = [
    "# Keel EXP 实验报告", "",
    "| 轮次 | 结果 | 完成卡（种子／总计） | 耗时 | Token | 费用（USD） | 返工 | 未提交次数 | 转派次数 | 最终验收 | 用户出场 |",
    "| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: |",
  ];
  const label = (m) => `${m.condition} r${m.rep}${m.dryRun ? (m.mockDeclineOffers ? "（mock 全拒领）" : "（mock）") : ""}`;
  const outcome = { resolved: "已完成", budget_exhausted: "预算耗尽", timeout: "超时", stalled: "账本停滞", error: "异常" };
  const value = (metric) => metric ?? "内核未提供";
  for (const m of results) {
    report.push(`| ${label(m)} | ${outcome[m.outcome]} | ${m.completedSeedCards}/${m.seedCards} ／ ${m.completedCards} | ${(m.durationMs / 1000).toFixed(2)} 秒 | ${value(m.tokens)} | ${value(m.costUsd)} | ${m.reworkCount} | ${m.unsubmittedCount} | ${m.transferCount} | ${m.acceptancePassed ? "通过" : "失败"} | ${m.userInterventions} |`);
  }
  report.push("", "| 轮次 | 认领抢锁 | 合并冲突 | 同文件跨成员改动 | 分工（实测／随机） | 自发子卡 | 自发邮件 | 有效邮件 | 成员自行解决分歧 |",
    "| --- | ---: | ---: | ---: | --- | ---: | ---: | --- | --- |");
  for (const m of results) {
    const d = m.divisionIndex;
    const mail = m.effectiveMail.total === 0 ? "无样本" : m.effectiveMail.rate === null
      ? "内核未提供" : percentage(m.effectiveMail.rate);
    const divergence = m.memberResolvedDivergences.total === 0 ? "无样本" : m.memberResolvedDivergences.rate === null
      ? "内核未提供" : percentage(m.memberResolvedDivergences.rate);
    report.push(`| ${label(m)} | ${value(m.claimContested)} | ${value(m.worktreeConflicts)} | ${value(m.crossMemberFileEdits)} | ${percentage(d.observed)} ／ ${percentage(d.randomExpected)} | ${m.spontaneousSubtasks} | ${m.spontaneousMail} | ${mail} | ${divergence} |`);
  }
  report.push("");
  const ids = [...new Set(results.flatMap((result) => result.agentIds))];
  report.push(`成员（配置默认模型${results.some(({ dryRun }) => dryRun) ? "，mock 不调用模型" : ""}）：${ids.map((id) => `${id}（${memberModels[id]}）`).join("、")}。`);
  if (results.some(({ condition }) => condition === "C1")) {
    report.push(`C1 秘书大脑：${secretaryId}（${memberModels["pi-member"]}，仅推荐）。`);
  }
  for (const m of results) {
    const { assignments, reviews, decisions, budget } = m.interventions;
    const { runs, tokens, costUsd } = m.coverage;
    const checks = m.acceptance.filter((entry) => entry.passed).length;
    report.push(`- ${label(m)} · 最终验收 ${checks}/${m.acceptance.length}。用户点名 ${assignments}、复核 ${reviews}、拍板 ${decisions}、预算提醒 ${budget} 次。Token 与费用覆盖分别为 ${tokens}/${runs}、${costUsd}/${runs} 次运行。`);
    report.push(`- ${label(m)} · 同时运行的任务峰值 ${m.peakTaskConcurrency}，自领邀请 ${m.offers} 次，互审运行 ${m.peerRuns} 次，秘书推荐 LLM ${m.recommendations.llm} 次、规则 ${m.recommendations.rule} 次。`);
    if (m.stall) {
      const { lastEvent, idleMs, activeRuns, claimable, pending, divergences = [] } = m.stall;
      report.push(`- ${label(m)} · 静默 ${(idleMs / 1000).toFixed(1)} 秒，最后事件 #${lastEvent?.seq ?? "—"} ${lastEvent?.kind ?? "—"}；活跃运行：${activeRuns.join("、") || "无"}；可领未领：${claimable.join("、") || "无"}；未完成：${Object.entries(pending).map(([key, state]) => `${key}=${state}`).join("、") || "无"}。`);
      if (divergences.length) report.push(`- ${label(m)} · 待处理分歧：${divergences.map(({ id, reason, key }) => `${key ?? id}（${reason ?? "未标注原因"}）`).join("、")}。`);
    }
  }
  if (results.some((m) => m.dryRun)) report.push("", "Mock 轮用于验证实验流程，分工数值由派活表或测试桩产生。");
  return report.join("\n") + "\n";
}

export async function analyze(dir) {
  const out = path.join(dir, "out");
  const [metadata, tasks, events, runs, board, actions] = await Promise.all(
    ["run", "tasks", "events", "runs", "board", "actions"].map((name) => readJson(path.join(out, `${name}.json`))),
  );
  const acceptance = [];
  for (const task of tasks) {
    const { passed, timedOut } = await runAcceptance(task, dir);
    acceptance.push({ key: task.key, command: task.acceptance, passed, timedOut });
  }
  const metrics = calculateMetrics({ metadata, tasks, events, runs, board, actions, acceptance });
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
