import type { AgentDescriptor, BoardItem, LedgerEvent, PendingEscalation } from "@keel/shared";
import type { AutonomyContext } from "./context.ts";
import { DEFAULT_AUTONOMY_CONFIG } from "../../config/agents.ts";
import { cooldownMs, repeatWindowMs } from "../availability.ts";

export function availableMembers(context: AutonomyContext, members: AgentDescriptor[]): AgentDescriptor[] {
  const load = new Map<string, number>();
  for (const item of context.board.listItems({ zone: "tasks", status: "active" })) {
    if (item.owner) load.set(item.owner, (load.get(item.owner) ?? 0) + 1);
  }
  const limit = context.config.maxOpenCardsPerMember;
  const count = (member: AgentDescriptor) => load.get(member.id) ?? 0;
  return members
    .filter((member) => member.status === "idle" && !member.queueLength && (limit <= 0 || count(member) < limit))
    .sort((left, right) => (left.costTier ?? 2) - (right.costTier ?? 2) || count(left) - count(right));
}

const secretary = "tianqing-secretary";

function continueTask(context: AutonomyContext, item: BoardItem, reason: string, serverRetry = false): string {
  const submission = item.payload.lastSubmission as { by: string; summary: string } | undefined;
  const feedback = context.board.rejectionReasons(item.id);
  const prompt = [
    `Continue task [${item.id}] "${item.title}" in the existing working copy. ${item.summary}`,
    reason,
    ...(submission ? [`Last submission by ${submission.by}: ${submission.summary}`] : []),
    ...feedback.map((comment, index) => `Change request ${index + 1}: ${comment}`),
    'Inspect the current files, address the feedback and run `keel submit "<summary>"` when ready.',
  ].join("\n\n");
  return context.runtime.enqueueRun(item.owner!, prompt, {
    sliceId: item.id, purpose: "task", requireSubmission: true, serverRetry,
    skipReview: context.resolveItemAutonomy(item).review === "none",
  }).runId;
}

type EscalationResult =
  | { status: "unavailable" }
  | { status: "waiting"; item: BoardItem }
  | { status: "transferred"; item: BoardItem; rerunId?: string }
  | { status: "decision"; item: BoardItem; divergence: BoardItem };

function pendingTransfer(item: BoardItem) {
  const pending = item.payload.pendingEscalation as PendingEscalation | undefined;
  return item.ownerState === "waiting" && pending?.from === item.owner ? pending : undefined;
}

export function escalateTask(context: AutonomyContext, item: BoardItem, reason: string): EscalationResult {
  const { board, runtime } = context;
  if (context.config.claimMode !== "cascade" || !item.owner || context.budget.isExhausted()) return { status: "unavailable" };
  const author = runtime.getAgent(item.owner);
  if (!author) return { status: "unavailable" };
  const higher = runtime.taskMembers().filter((member) => (member.costTier ?? 2) > (author.costTier ?? 2));
  if (!higher.length) return { status: "unavailable" };
  const next = availableMembers(context, higher)[0];
  const writing = runtime.listRuns({ itemId: item.id, agentId: item.owner }).some((run) =>
    run.purpose === "task" && (run.state === "running" || run.state === "queued"));
  const pending = pendingTransfer(item);
  const hasSubmission = pending?.hasSubmission ?? (item.ownerState === "reviewing" ||
    (pending !== undefined && (item.payload.lastReview as { escalated?: boolean } | undefined)?.escalated === true));
  if (!next || writing || !board.isLeafTaskClaimable(item)) {
    const targetTier = Math.min(...higher.map((member) => member.costTier ?? 2));
    if (pending?.targetTier === targetTier && Number.isFinite(pending.since)) return { status: "waiting", item };
    const waiting = board.waitForTransfer(item, {
      from: item.owner, reason, targetTier,
      since: pending && Number.isFinite(pending.since) ? pending.since : Date.now(),
      hasSubmission,
    });
    return { status: "waiting", item: waiting };
  }
  const assigned = board.transferTask(item.id, { from: item.owner, to: next.id, reason, at: new Date().toISOString() });
  try {
    return { status: "transferred", item: assigned, rerunId: continueTask(context, assigned, reason) };
  } catch (error) {
    // The new owner could not start: stop here and let a person decide instead of leaving the task idle.
    const waiting = board.restoreOwnership(item.id, next.id, next.id, "waiting", reason) ?? assigned;
    const divergence = context.requestTransferDecision(waiting,
      `${next.id} 接手后无法开始运行，请检查运行设置并决定如何继续：${String(error)}`, hasSubmission);
    return { status: "decision", item: board.getItem(item.id)!, divergence };
  }
}

export function resumeEscalations(context: AutonomyContext): number | undefined {
  const configured = context.config.escalationWaitMs;
  const limit = Number.isFinite(configured) && configured >= 0 ? configured : DEFAULT_AUTONOMY_CONFIG.escalationWaitMs;
  let nextDeadline = Infinity;
  for (const item of context.board.listItems({ zone: "tasks", status: "active" })) {
    const pending = pendingTransfer(item);
    if (!pending) continue;
    const expired = Date.now() >= pending.since + limit;
    if (!expired) {
      const result = escalateTask(context, item, pending.reason);
      if (result.status === "transferred" || result.status === "decision") continue;
      if (result.status === "waiting") {
        nextDeadline = Math.min(nextDeadline, pendingTransfer(result.item)!.since + limit);
        continue;
      }
    }
    context.board.amendItem({ itemId: item.id, actor: secretary, payloadPatch: { pendingEscalation: null } });
    const message = expired ? `等待第 ${pending.targetTier} 档成员超时` : "预算不足或没有更高档的成员";
    context.requestTransferDecision(item, `${message}，请决定如何继续：${pending.reason}`, pending.hasSubmission);
  }
  return Number.isFinite(nextDeadline) ? nextDeadline - Date.now() : undefined;
}

function replaceUnavailable(context: AutonomyContext, item: BoardItem): void {
  const { board, runtime } = context;
  const owner = item.owner!;
  const tier = runtime.getAgent(owner)?.costTier ?? 2;
  const members = runtime.taskMembers().filter(member => (member.costTier ?? 2) >= tier);
  const next = availableMembers(context, members)[0] ?? members.find(member =>
    member.id === owner && member.status === "idle" && !member.queueLength);
  if (!next || context.budget.isExhausted() || !board.isLeafTaskClaimable(item)) return;
  const previous = Array.isArray(item.payload.previousAuthors) ? item.payload.previousAuthors : [];
  const reason = "成员暂时不可用，继续处理原任务。";
  board.amendItem({ itemId: item.id, actor: secretary, reason: "task:replace-unavailable", payloadPatch: {
    environmentWait: null, previousAuthors: [...new Set([...previous, owner])], selfCheck: null, spotCheck: null,
  } });
  const assigned = board.restoreOwnership(item.id, owner, next.id, "editing", reason);
  if (assigned?.owner === next.id) continueTask(context, assigned, reason);
}

export function resumeUnavailableTasks(context: AutonomyContext): number | undefined {
  let pending = false;
  for (const item of context.board.listItems({ zone: "tasks", status: "active" })) {
    if (item.ownerState === "reviewing" && item.payload.reviewWait && !context.budget.isExhausted()) {
      if (!context.resumeReview(item)) pending = true;
      continue;
    }
    if (!item.owner || item.ownerState !== "waiting" || item.payload.environmentWait !== item.owner) continue;
    replaceUnavailable(context, item);
    if (context.board.getItem(item.id)?.payload.environmentWait) pending = true;
  }
  return pending ? cooldownMs : undefined;
}

function handleEnvironmentFailure(context: AutonomyContext, item: BoardItem, event: LedgerEvent): void {
  const reason = String(event.payload.error);
  if (event.payload.retryServer && !context.budget.isExhausted()) {
    continueTask(context, item, reason, true);
    return;
  }
  const issue = String(event.payload.environmentIssue);
  const history = (item.payload.environmentFailures ?? {}) as Record<string, number>;
  const now = Date.now();
  if (now - (history[issue] ?? 0) < repeatWindowMs) {
    context.board.flagBlocked(item.id, secretary, `${event.actor}：${reason}`);
    return;
  }
  context.board.amendItem({ itemId: item.id, actor: secretary, reason: "task:environment", payloadPatch: {
    environmentFailures: { ...history, [issue]: now }, environmentWait: item.owner,
  } });
  const waiting = context.board.restoreOwnership(item.id, event.actor, event.actor, "waiting", reason);
  if (waiting) replaceUnavailable(context, waiting);
}

export function handleTaskFailure(context: AutonomyContext, event: LedgerEvent): void {
  if (!event.refId || event.payload.purpose !== "task" ||
      event.payload.state !== "failed" || event.payload.submitted || event.payload.interrupted) return;
  const item = context.board.getItem(event.refId);
  if (!item || item.zone !== "tasks" || item.status !== "active" || item.owner !== event.actor ||
      item.ownerState !== "editing" || item.payload.activeConflictRunId === event.payload.runId) return;
  if (event.payload.environmentIssue) return handleEnvironmentFailure(context, item, event);
  if (context.config.claimMode !== "cascade") return;
  const previous = item.payload.taskFailures as { by: string; count: number } | undefined;
  const count = (previous?.by === event.actor ? previous.count : 0) + 1;
  const reason = `${event.actor} 运行失败 ${count} 次：${String(event.payload.error ?? "未提供原因").slice(0, 400)}`;
  const updated = context.board.amendItem({
    itemId: item.id, actor: secretary, reason: "task:run-failed",
    payloadPatch: { taskFailures: { by: event.actor, count } },
  });
  if (!context.budget.isExhausted() && count < context.config.maxRejectionsBeforeEscalate) {
    continueTask(context, updated, reason);
  } else if (escalateTask(context, updated, reason).status === "unavailable") {
    context.board.flagBlocked(item.id, secretary, `${reason}。请检查任务并决定如何继续。`);
  }
}
