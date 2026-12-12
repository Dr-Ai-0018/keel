import { tailFeedback } from "./common.mjs";
import { actualModelLabel, modelRows, modelWarning } from "./models.mjs";
import { summarizeRunCosts } from "./usage.mjs";

export function humanRequests(item, board, events) {
  const requests = board.filter((entry) => entry.zone === "divergences" && entry.status === "active"
    && entry.payload.refItemId === item.id).map((entry) => entry.summary || entry.title);
  if (item.status !== "active" || item.payload.pendingEscalation) return requests;
  const latest = events.findLast((event) => event.refId === item.id &&
    ["task.blocked", "highlight.flagged", "run.queued", "task.escalated", "item.reviewed"].includes(event.kind));
  if (latest?.kind === "task.blocked") requests.push(latest.payload.reason);
  if (!requests.length && latest?.kind === "highlight.flagged" && /人工审核|自动分配失败|未调用 submit/.test(latest.payload.note)) {
    requests.push(latest.payload.note);
  }
  return requests;
}

const text = (value) => tailFeedback(String(value)).replace(/\s+/g, " ").trim();
const money = ({ knownCostUsd, coverage }) => `$${knownCostUsd.toFixed(6)}（计价 ${coverage.costUsd}/${coverage.runs} 次）`;

export function trialReport({ metadata, tasks, events, board, runs, prices }) {
  const costs = summarizeRunCosts(events, runs, prices);
  const models = modelRows(metadata.agentIds, { ...metadata.modelConfigs, ...metadata.runModelEvidence }, events, metadata.expectedModels);
  const cards = tasks.map((task) => {
    const id = metadata.itemIds[task.key];
    const item = board.find((entry) => entry.id === id);
    const history = events.filter((event) => event.refId === id);
    const authors = [];
    for (const { kind, actor, payload } of history) {
      const author = kind === "owner.claimed" ? payload.owner ?? actor : kind === "task.escalated" ? payload.to : null;
      if (author && author !== authors.at(-1)) authors.push(author);
    }
    const transfers = history.filter(({ kind }) => kind === "task.escalated");
    const changes = history.filter(({ kind, payload }) => kind === "item.reviewed" && payload.verdict === "changes");
    const requests = item ? humanRequests(item, board, history) : [];
    if (metadata.stalled?.includes(task.key) && !requests.length) requests.push("没有在运行的成员，任务长时间没有进展");
    const checks = history.filter(({ kind }) => kind === "review.check");
    const passed = item?.status === "resolved" && checks.at(-1)?.payload.passed === true;
    const lines = [
      `## ${text(task.title)}`,
      `- 负责人：${item?.payload.lastSubmission?.by ?? authors.at(-1) ?? "未分配"}；转手链：${authors.join(" → ") || "无"}`,
      `- 审核：${history.filter(({ kind }) => kind === "review.verdict").map(({ actor }) => actor).join("、") || "无"}`,
      `- 验收：${passed ? "通过" : item?.status === "resolved" ? "已结束，缺少通过记录" : "未通过或未完成"}；退回 ${changes.length} 次；需要用户出面 ${requests.length} 次`,
      `- 花费：${money(summarizeRunCosts(history, runs.filter((run) => run.itemId === id), prices))}`,
      ...transfers.map(({ payload }) => `- 转交 ${payload.from} → ${payload.to}：${text(payload.reason)}`),
      ...changes.map(({ actor, payload }) => `- ${actor} 退回：${text(payload.comment || "未说明理由")}`),
      ...requests.map((reason) => `- 待处理：${text(reason)}`),
    ];
    return { lines, transfers: transfers.length, requests: requests.length, changes: changes.length, passed };
  });
  const sum = (field) => cards.reduce((total, card) => total + card[field], 0);
  const seconds = (Date.parse(metadata.finishedAt) - Date.parse(metadata.startedAt)) / 1000;
  return [
    `# ${metadata.dryRun ? "模拟试用（不执行清单中的验收命令）" : "真实试用"}`, "",
    `结束原因：${metadata.outcome}；通过 ${cards.filter((card) => card.passed).length}/${tasks.length} 张；总耗时 ${seconds.toFixed(1)} 秒。`,
    `总花费（官方单价口径）：${money(costs)}。优先用上报金额，其余按用量估算；未计价不代表免费。`,
    `升级转手 ${sum("transfers")} 次，退回 ${sum("changes")} 次，需要用户出面 ${sum("requests")} 次（按待处理事项计，不含预算停止）。`, "",
    ...(!metadata.agentIds.includes("claude-member") ? ["Claude 未参加本轮。"] : []),
    ...(modelWarning(models) ? [modelWarning(models)] : []),
    ...models.map((row) => `- ${row.id}：预期 ${row.expected}，核对结果 ${actualModelLabel(row)}`),
    ...cards.flatMap(({ lines }) => ["", ...lines]), "",
  ].join("\n");
}
