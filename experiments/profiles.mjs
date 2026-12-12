// Member profiles built from every real experiment round (never from mock rounds).
// Raw round directories are read-only input; the profile can always be rebuilt from them.
import { readdir, mkdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { human, isMain, readJson, writeJson } from "./common.mjs";
import { withLegacyTaskTypes } from "./metrics.mjs";
import { loadPrices, summarizeRunCosts } from "./usage.mjs";

const usage = "node experiments/profiles.mjs --runs <实验运行根目录> [--prices <价格文件>]";
const clip = (text, n = 200) => String(text ?? "").replace(/\s+/g, " ").trim().slice(0, n);
const itemRef = (event) => event.payload.itemId ?? event.refId;

/** One round → per-card outcome and every review, keyed by seed card type. */
export function profileRun({ name, metadata, tasks, events, runs, costs }) {
  const members = new Set(metadata.agentIds);
  const cards = new Map();
  for (const task of tasks) {
    const itemId = metadata.itemIds?.[task.key];
    if (itemId) cards.set(itemId, { key: task.key, type: task.taskType ?? task.type ?? "unknown", submitters: [], reviews: [] });
  }
  for (const event of events) {
    const card = cards.get(itemRef(event));
    if (!card) continue;
    if (event.kind === "item.submitted" && members.has(event.actor)) card.submitters.push(event.actor);
    if (event.kind === "item.reviewed") {
      card.reviews.push({
        reviewer: event.payload.by ?? event.actor,
        author: event.payload.previousOwner ?? card.submitters.at(-1) ?? null,
        verdict: event.payload.escalated ? "escalate" : event.payload.verdict,
        comment: clip(event.payload.comment),
      });
    }
  }
  const costByRun = new Map((costs ?? []).map((row) => [row.runId, row.reportedCostUsd ?? row.estimatedCostUsd ?? null]));
  const taskRuns = new Map();
  for (const run of runs) {
    if (run.purpose !== "task" || !cards.has(run.itemId) || !members.has(run.agentId)) continue;
    const key = `${run.itemId}|${run.agentId}`;
    const row = taskRuns.get(key) ?? { runs: 0, durationMs: 0, costUsd: 0, costKnown: true };
    row.runs += 1;
    row.durationMs += run.durationMs ?? 0;
    const cost = costByRun.get(run.runId);
    if (typeof cost === "number") row.costUsd += cost;
    else row.costKnown = false;
    taskRuns.set(key, row);
  }
  return {
    name,
    condition: metadata.condition,
    rep: metadata.rep,
    startedAt: metadata.startedAt,
    cards: [...cards].map(([itemId, card]) => {
      const approved = card.reviews.findLast((review) => review.verdict === "approve");
      const finisher = approved?.author ?? card.submitters.at(-1) ?? null;
      const rejections = card.reviews.filter((review) => review.verdict === "changes");
      const work = Object.fromEntries([...taskRuns]
        .filter(([key]) => key.startsWith(`${itemId}|`))
        .map(([key, row]) => [key.split("|")[1], row]));
      return { itemId, key: card.key, type: card.type, finisher, approved: Boolean(approved),
        firstPass: Boolean(approved) && rejections.length === 0, rejections, reviews: card.reviews, work };
    }),
  };
}

const emptyType = () => ({ finished: 0, firstPass: 0, rejectedTimes: 0, taskRuns: 0, durationMs: 0, costUsd: 0 });

/** Many rounds → member × card-type profile plus review behaviour. */
export function aggregateProfiles(rounds) {
  const members = {};
  const member = (id) => (members[id] ??= {
    rounds: 0, types: {}, rejectionReasons: [],
    reviews: { given: 0, approve: 0, changes: 0, escalate: 0, catches: [] },
  });
  for (const round of rounds) {
    const seen = new Set();
    for (const card of round.cards) {
      for (const [agentId, row] of Object.entries(card.work)) {
        const stats = (member(agentId).types[card.type] ??= emptyType());
        stats.taskRuns += row.runs;
        stats.durationMs += row.durationMs;
        stats.costUsd += row.costUsd;
        seen.add(agentId);
      }
      if (card.finisher && card.approved) {
        const stats = (member(card.finisher).types[card.type] ??= emptyType());
        stats.finished += 1;
        if (card.firstPass) stats.firstPass += 1;
        seen.add(card.finisher);
      }
      for (const rejection of card.rejections) {
        if (!rejection.author) continue;
        const target = member(rejection.author);
        (target.types[card.type] ??= emptyType()).rejectedTimes += 1;
        target.rejectionReasons.push({ round: round.name, card: card.key, by: rejection.reviewer, comment: rejection.comment });
      }
      for (const review of card.reviews) {
        if (review.reviewer === human || !review.reviewer) continue;
        const stats = member(review.reviewer).reviews;
        stats.given += 1;
        if (review.verdict in stats) stats[review.verdict] += 1;
        if (review.verdict !== "approve") {
          stats.catches.push({ round: round.name, card: card.key, author: review.author, comment: review.comment });
        }
        seen.add(review.reviewer);
      }
    }
    for (const id of seen) member(id).rounds += 1;
  }
  return members;
}

const pct = (a, b) => (b ? `${Math.round((a / b) * 100)}%` : "—");

export function formatProfiles(profile) {
  const lines = ["# 成员画像", "", `由 ${profile.rounds.length} 个真实轮次汇总，生成于 ${profile.generatedAt}。原始记录不动，可随时重算。`, ""];
  if (profile.excluded.length) {
    lines.push("未计入：", ...profile.excluded.map(({ name, reason }) => `- ${name}：${reason}`), "");
  }
  const types = [...new Set(Object.values(profile.members).flatMap((m) => Object.keys(m.types)))].sort();
  lines.push(`| 成员 | 参与轮次 | ${types.map((t) => `${t}（完成／一次过）`).join(" | ")} | 被退回 | 执行任务花费 USD | 审活（通过／退回／升级） |`);
  lines.push(`| --- | ---: | ${types.map(() => "---:").join(" | ")} | ---: | ---: | --- |`);
  for (const [id, m] of Object.entries(profile.members).sort()) {
    const cells = types.map((t) => {
      const s = m.types[t];
      return s && s.finished ? `${s.finished}／${pct(s.firstPass, s.finished)}` : "—";
    });
    const rejected = Object.values(m.types).reduce((sum, s) => sum + s.rejectedTimes, 0);
    const cost = Object.values(m.types).reduce((sum, s) => sum + s.costUsd, 0);
    const r = m.reviews;
    lines.push(`| ${id} | ${m.rounds} | ${cells.join(" | ")} | ${rejected} | ${cost.toFixed(2)} | ${r.given}（${r.approve}／${r.changes}／${r.escalate}） |`);
  }
  for (const [id, m] of Object.entries(profile.members).sort()) {
    if (!m.rejectionReasons.length && !m.reviews.catches.length) continue;
    lines.push("", `## ${id}`);
    if (m.rejectionReasons.length) {
      lines.push("", "被退回的原因（最近 5 条）：", ...m.rejectionReasons.slice(-5).map((r) => `- ${r.card}（${r.by}）：${r.comment}`));
    }
    if (m.reviews.catches.length) {
      lines.push("", "审活时退回／升级（最近 5 条）：", ...m.reviews.catches.slice(-5).map((c) => `- ${c.card}（作者 ${c.author}）：${c.comment}`));
    }
  }
  return lines.join("\n") + "\n";
}

/** Compact per-member summary the secretary reads when allocating cards. */
export function formatProfileBrief(profile) {
  return Object.entries(profile.members ?? {}).sort().map(([id, m]) => {
    const types = Object.entries(m.types)
      .filter(([, s]) => s.finished)
      .map(([type, s]) => `${type} ${s.finished} 张/一次过 ${pct(s.firstPass, s.finished)}`)
      .join("，") || "暂无完成记录";
    const rejected = Object.values(m.types).reduce((sum, s) => sum + s.rejectedTimes, 0);
    const lastReason = m.rejectionReasons.at(-1)?.comment;
    const r = m.reviews;
    return `- ${id}（${m.rounds} 轮）：${types}；被退回 ${rejected} 次${lastReason ? `（最近：${clip(lastReason, 80)}）` : ""}；`
      + `审活 ${r.given} 次，退回 ${r.changes} 次`;
  }).join("\n");
}

async function loadRound(dir, prices) {
  const out = path.join(dir, "out");
  const [metadata, rawTasks, events, runs] = await Promise.all(
    ["run", "tasks", "events", "runs"].map((name) => readJson(path.join(out, `${name}.json`))),
  );
  const tasks = await withLegacyTaskTypes(metadata.project, rawTasks);
  const { runCosts: costs } = summarizeRunCosts(events, runs, prices, metadata.agentIds);
  return { metadata, tasks, events, runs, costs };
}

export async function buildProfiles(runsRoot, { prices } = {}) {
  const profileDir = path.join(runsRoot, "profiles");
  const excludeFile = path.join(profileDir, "excluded.json");
  const excluded = existsSync(excludeFile) ? await readJson(excludeFile) : [];
  const skip = new Set(excluded.map(({ name }) => name));
  const rounds = [];
  for (const name of (await readdir(runsRoot)).sort()) {
    const dir = path.join(runsRoot, name);
    if (name.endsWith("-worktrees") || skip.has(name) || !existsSync(path.join(dir, "out", "run.json"))) continue;
    const round = await loadRound(dir, prices);
    if (round.metadata.dryRun) continue;
    rounds.push(profileRun({ name, ...round }));
  }
  const profile = {
    generatedAt: new Date().toISOString(),
    rounds: rounds.map(({ name, condition, rep, startedAt }) => ({ name, condition, rep, startedAt })),
    excluded,
    members: aggregateProfiles(rounds),
  };
  await mkdir(profileDir, { recursive: true });
  await writeJson(path.join(profileDir, "profiles.json"), profile);
  await writeFile(path.join(profileDir, "profiles.md"), formatProfiles(profile), "utf8");
  return profile;
}

if (isMain(import.meta.url)) {
  const args = process.argv.slice(2);
  const runsAt = args.indexOf("--runs");
  const pricesAt = args.indexOf("--prices");
  if (runsAt < 0 || !args[runsAt + 1] || args.includes("--help")) {
    console.log(usage);
  } else {
    try {
      const prices = pricesAt >= 0 ? await loadPrices(args[pricesAt + 1]) : undefined;
      const profile = await buildProfiles(path.resolve(args[runsAt + 1]), { prices });
      console.log(`画像已更新：${profile.rounds.length} 个真实轮次，${Object.keys(profile.members).length} 名成员`);
    } catch (error) {
      console.error(error.message);
      process.exitCode = 1;
    }
  }
}
