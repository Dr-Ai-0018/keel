import type { DatabaseSync } from "node:sqlite";
import type {
  AgentDescriptor,
  AutonomyConfig,
  BoardItem,
  DivergencePayload,
  ItemAutonomy,
  PeerReviewVerdict,
  RecommendCandidate,
  RecommendResult,
  ReviewPolicy,
  SovereignDecisionInput,
} from "@keel/shared";
import { DEFAULT_AUTONOMY_CONFIG } from "../config/agents.ts";
import { KernelError } from "../infrastructure/errors.ts";
import type { BlackboardService } from "./blackboard.ts";
import type { BudgetService } from "./budget.ts";
import type { KernelEventBus } from "./event-bus.ts";
import type { RuntimeService } from "./runtime.ts";
import type { WorktreeService } from "./worktree.ts";

interface MemberStats {
  completedRuns: number;
  rejections: number;
  avgDurationMs: number;
}

export function extractJsonFromText(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("Empty response");
  }
  // 1. Try direct JSON parse
  try {
    return JSON.parse(trimmed);
  } catch {
    // continue
  }
  // 2. Try fenced ```json ... ``` or ``` ... ``` blocks
  const fenceRegex = /```(?:json)?\s*([\s\S]*?)```/gi;
  for (const match of trimmed.matchAll(fenceRegex)) {
    const inner = match[1]?.trim();
    if (!inner) continue;
    try {
      return JSON.parse(inner);
    } catch {
      // try next block
    }
  }
  // 3. Try outermost {...}
  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
  }
  throw new Error("No valid JSON object found in model output");
}

function tokenizeKeywords(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9\u4e00-\u9fa5_-]+/)
    .filter((w) => w.length >= 2);
}

export class AutonomyService {
  private readonly db: DatabaseSync;
  private readonly board: BlackboardService;
  private readonly bus: KernelEventBus;
  private readonly runtime: RuntimeService;
  private readonly budget: BudgetService;
  private readonly worktree: WorktreeService;
  private config: AutonomyConfig;
  private readonly unsubscribers: Array<() => void> = [];
  private readonly lastOfferByAgent = new Map<string, { at: number; claimableKey: string }>();
  private swarmTimer: ReturnType<typeof setTimeout> | null = null;
  private swarmRecheckTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  constructor(
    db: DatabaseSync,
    board: BlackboardService,
    bus: KernelEventBus,
    runtime: RuntimeService,
    budget: BudgetService,
    worktree: WorktreeService,
    config: Partial<AutonomyConfig> = {},
  ) {
    this.db = db;
    this.board = board;
    this.bus = bus;
    this.runtime = runtime;
    this.budget = budget;
    this.worktree = worktree;
    this.config = { ...DEFAULT_AUTONOMY_CONFIG, ...config };
    this.attachListeners();
  }

  getConfig(): AutonomyConfig {
    return { ...this.config };
  }

  updateConfig(patch: Partial<AutonomyConfig>): AutonomyConfig {
    this.config = { ...this.config, ...patch };
    if (this.config.enabled) {
      this.scheduleSwarmCheck();
    } else if (this.swarmRecheckTimer) {
      clearTimeout(this.swarmRecheckTimer);
      this.swarmRecheckTimer = null;
    }
    return this.getConfig();
  }

  dispose(): void {
    this.disposed = true;
    if (this.swarmTimer) {
      clearTimeout(this.swarmTimer);
      this.swarmTimer = null;
    }
    if (this.swarmRecheckTimer) {
      clearTimeout(this.swarmRecheckTimer);
      this.swarmRecheckTimer = null;
    }
    for (const unsub of this.unsubscribers) {
      unsub();
    }
    this.unsubscribers.length = 0;
  }

  private attachListeners(): void {
    const triggers = [
      "run.finished",
      "item.created",
      "item.amended",
      "owner.released",
      "item.reviewed",
    ] as const;
    for (const kind of triggers) {
      this.unsubscribers.push(
        this.bus.subscribe(kind, () => {
          if (this.config.enabled && !this.disposed) {
            this.scheduleSwarmCheck();
          }
        }),
      );
    }
  }

  resolveItemAutonomy(item: BoardItem): {
    selfClaim: boolean;
    review: ReviewPolicy;
    reviewer?: string;
    useWorktree: boolean;
  } {
    const raw = (item.payload.autonomy ?? {}) as ItemAutonomy;
    const legacySkip = item.payload.skipReview === true;
    const review: ReviewPolicy =
      raw.review === "human" || raw.review === "peer" || raw.review === "none"
        ? raw.review
        : legacySkip
          ? "none"
          : this.config.defaultReview;
    const selfClaim =
      typeof raw.selfClaim === "boolean" ? raw.selfClaim : this.config.defaultSelfClaim;
    const reviewer = typeof raw.reviewer === "string" && raw.reviewer.trim().length > 0 ? raw.reviewer.trim() : undefined;
    const useWorktree = typeof raw.useWorktree === "boolean" ? raw.useWorktree : true;
    return { selfClaim, review, reviewer, useWorktree };
  }

  listSelfClaimableItems(): BoardItem[] {
    const tasks = this.board.listItems({ zone: "tasks", status: "active" });
    return tasks.filter((item) => {
      if (item.owner) return false;
      if (!this.board.isLeafTaskClaimable(item)) return false;
      return this.resolveItemAutonomy(item).selfClaim;
    });
  }

  private collectMemberStats(agentId: string): MemberStats {
    const runRows = this.db
      .prepare(
        `SELECT status, duration_ms FROM runs
         WHERE agent_id = ? AND purpose = 'task'
         ORDER BY started_at DESC LIMIT 30`,
      )
      .all(agentId) as Array<{ status: string; duration_ms: number | null }>;
    const completed = runRows.filter((r) => r.status === "finished" || r.status === "done");
    const durations = completed
      .map((r) => r.duration_ms)
      .filter((d): d is number => typeof d === "number" && Number.isFinite(d));
    const avgDurationMs =
      durations.length > 0 ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length) : 0;

    const rejectRow = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM ledger_events
         WHERE kind = 'item.reviewed'
           AND json_extract(payload, '$.verdict') = 'changes'
           AND json_extract(payload, '$.previousOwner') = ?`,
      )
      .get(agentId) as { cnt: number } | undefined;

    return {
      completedRuns: completed.length,
      rejections: Number(rejectRow?.cnt ?? 0),
      avgDurationMs,
    };
  }

  private scoreByRules(item: BoardItem, members: AgentDescriptor[]): RecommendCandidate[] {
    const itemTokens = new Set(tokenizeKeywords(`${item.title} ${item.summary} ${item.kind}`));
    const scored = members.map((agent) => {
      const stats = this.collectMemberStats(agent.id);
      let score = 0.5;
      const reasons: string[] = [];

      const matchedCaps = agent.capabilities.filter((cap) => {
        const capTokens = tokenizeKeywords(cap);
        return capTokens.some((t) => itemTokens.has(t));
      });
      if (matchedCaps.length > 0) {
        score += Math.min(0.25, matchedCaps.length * 0.12);
        reasons.push(`匹配能力 ${matchedCaps.join("/")}`);
      }

      const queueLen = agent.queueLength ?? 0;
      if (agent.status === "idle" && queueLen === 0) {
        score += 0.2;
        reasons.push("当前空闲");
      } else {
        score -= Math.min(0.25, (queueLen + (agent.status === "running" ? 1 : 0)) * 0.1);
        reasons.push(`队列 ${queueLen}`);
      }

      if (stats.completedRuns > 0) {
        score += Math.min(0.1, stats.completedRuns * 0.02);
        reasons.push(`近期完成 ${stats.completedRuns} 次`);
      }
      if (stats.rejections > 0) {
        score -= Math.min(0.15, stats.rejections * 0.05);
        reasons.push(`返工 ${stats.rejections} 次`);
      }

      const clamped = Number(Math.max(0.05, Math.min(0.99, score)).toFixed(2));
      return {
        agentId: agent.id,
        score: clamped,
        reason: reasons.length > 0 ? reasons.join("，") : "规则默认排序",
      };
    });

    return scored.sort((a, b) => b.score - a.score);
  }

  async recommendAssignees(
    itemId: string,
    options: { mode?: "llm" | "rule" } = {},
  ): Promise<RecommendResult> {
    const item = this.board.getItem(itemId);
    if (!item) {
      throw new KernelError(`Board item not found: ${itemId}`, 400, "ITEM_NOT_FOUND");
    }

    const members = this.runtime.listAgents().filter((a) => a.role === "member");
    const ruleCandidates = this.scoreByRules(item, members);
    const brainId = this.config.secretaryBrainAgentId;

    let result: RecommendResult = {
      itemId,
      source: "rule",
      brainAgentId: brainId,
      candidates: ruleCandidates,
    };

    if (options.mode !== "rule" && brainId && members.length > 0) {
      const brainAgent = this.runtime.getAgent(brainId);
      if (!brainAgent) {
        result.fallbackReason = `Secretary brain agent not registered: ${brainId}`;
      } else {
        try {
          const memberBriefs = members.map((m) => ({
            agentId: m.id,
            name: m.name,
            adapter: m.adapter,
            capabilities: m.capabilities,
            status: m.status,
            queueLength: m.queueLength ?? 0,
            stats: this.collectMemberStats(m.id),
          }));
          const prompt = [
            "You are the Keel secretary brain. Rank the best candidate members to take on the task below.",
            "Return STRICT JSON ONLY (no markdown prose outside JSON) with shape:",
            '{"candidates":[{"agentId":"<id>","score":0.9,"reason":"<one short Chinese sentence>"}]}',
            "",
            `Task [${item.id}]: ${item.title}`,
            `Summary: ${item.summary}`,
            `Members: ${JSON.stringify(memberBriefs)}`,
          ].join("\n");

          const brainOutput = await this.runtime.invokeDirectForSecretary(
            brainAgent,
            prompt,
            this.config.secretaryBrainTimeoutMs,
            itemId,
          );
          const parsed = extractJsonFromText(brainOutput) as { candidates?: unknown };
          const validIds = new Set(members.map((m) => m.id));
          if (!Array.isArray(parsed?.candidates)) {
            throw new Error("Missing candidates array in secretary brain JSON");
          }

          const cleaned: RecommendCandidate[] = [];
          const seen = new Set<string>();
          for (const rawCand of parsed.candidates) {
            if (!rawCand || typeof rawCand !== "object") continue;
            const c = rawCand as Record<string, unknown>;
            const agentId = typeof c.agentId === "string" ? c.agentId.trim() : "";
            if (!validIds.has(agentId) || seen.has(agentId)) continue;
            seen.add(agentId);
            const rawScore = typeof c.score === "number" && Number.isFinite(c.score) ? c.score : 0.5;
            const score = Number(Math.max(0, Math.min(1, rawScore)).toFixed(2));
            const reason =
              typeof c.reason === "string" && c.reason.trim().length > 0
                ? c.reason.trim().slice(0, 140)
                : "秘书大脑推荐";
            cleaned.push({ agentId, score, reason });
          }

          if (cleaned.length === 0) {
            throw new Error("Secretary brain returned no valid member agentIds");
          }
          // Append any unmentioned members from rule fallback
          for (const fallbackCand of ruleCandidates) {
            if (!seen.has(fallbackCand.agentId)) {
              cleaned.push({ ...fallbackCand, score: Math.min(fallbackCand.score, 0.3) });
            }
          }
          cleaned.sort((a, b) => b.score - a.score);
          result = {
            itemId,
            source: "llm",
            brainAgentId: brainId,
            candidates: cleaned,
          };
        } catch (err) {
          result = {
            itemId,
            source: "rule",
            brainAgentId: brainId,
            fallbackReason: err instanceof Error ? err.message : String(err),
            candidates: ruleCandidates,
          };
        }
      }
    }

    this.board.appendEvent(
      "tianqing-secretary",
      "secretary.recommended",
      {
        itemId: result.itemId,
        source: result.source,
        brainAgentId: result.brainAgentId,
        ...(result.fallbackReason ? { fallbackReason: result.fallbackReason } : {}),
        candidates: result.candidates,
      },
      itemId,
    );

    return result;
  }

  private pickPeerReviewer(authorId: string, preferredReviewer?: string): AgentDescriptor | null {
    const members = this.runtime.listAgents().filter((a) => a.role === "member" && a.id !== authorId);
    if (members.length === 0) {
      return null;
    }
    if (preferredReviewer && preferredReviewer !== authorId) {
      const explicit = members.find((m) => m.id === preferredReviewer);
      if (explicit) return explicit;
    }
    const author = this.runtime.getAgent(authorId);
    const sortByAvailability = (list: AgentDescriptor[]): AgentDescriptor[] =>
      [...list].sort((a, b) => {
        const busyA = (a.status === "running" ? 1 : 0) + (a.queueLength ?? 0);
        const busyB = (b.status === "running" ? 1 : 0) + (b.queueLength ?? 0);
        return busyA - busyB;
      });

    if (author) {
      const diffHarness = members.filter((m) => m.adapter !== author.adapter);
      if (diffHarness.length > 0) {
        return sortByAvailability(diffHarness)[0]!;
      }
    }
    return sortByAvailability(members)[0]!;
  }

  mergeBeforeAutoApprove(itemId: string): { conflict: boolean; conflictFiles?: string[] } {
    const item = this.board.getItem(itemId);
    if (!item) {
      return { conflict: false };
    }
    const merge = this.worktree.mergeWorktree(item, this.runtime.getWorkspaceDir());
    return {
      conflict: Boolean(merge.conflict),
      conflictFiles: merge.conflictFiles,
    };
  }

  handleSubmission(
    itemId: string,
    authorId: string,
    submitSummary: string,
    options: { alreadyMerged?: boolean } = {},
  ): { peerReviewRunId?: string } {
    const item = this.board.getItem(itemId);
    if (!item) {
      return {};
    }
    const policy = this.resolveItemAutonomy(item);

    if (policy.review === "none") {
      // Auto-approved (skipReview) -> merge worktree if not already merged before resolve
      if (!options.alreadyMerged && item.status === "resolved") {
        this.worktree.mergeWorktree(item, this.runtime.getWorkspaceDir());
      }
      return {};
    }

    if (policy.review !== "peer") {
      return {};
    }

    if (this.budget.isExhausted()) {
      this.board.flagHighlight(
        itemId,
        "tianqing-secretary",
        `预算已耗尽，无法发起交叉复核，请人工复核「${item.title}」。`,
      );
      return {};
    }

    const reviewer = this.pickPeerReviewer(authorId, policy.reviewer);
    if (!reviewer) {
      this.board.flagHighlight(
        itemId,
        "tianqing-secretary",
        `没有其他可用成员进行交叉复核，请人工复核「${item.title}」。`,
      );
      return {};
    }

    const diffSummary = this.worktree.getDiffSummary(itemId, this.runtime.getWorkspaceDir());
    const prompt = [
      `You are reviewing a teammate's submission for task [${item.id}] "${item.title}".`,
      `Author: ${authorId}`,
      `Submission summary: ${submitSummary}`,
      "",
      "Inspect the task requirements, artifacts, and diff carefully, then record your review decision using ONE of:",
      '- Approve: keel review approve "<concise approval note>"',
      '- Request changes: keel review changes "<specific actionable issues to fix>"',
      '- Escalate to human (if ambiguous or disputed): keel review escalate "<reason for human decision>"',
    ].join("\n");

    const queued = this.runtime.enqueueRun(reviewer.id, prompt, {
      sliceId: item.id,
      purpose: "review",
      reviewItemId: item.id,
      reviewDiff: diffSummary,
      useWorktree: false,
      requireSubmission: false,
    });

    this.board.appendEvent(
      "tianqing-secretary",
      "review.requested",
      {
        itemId: item.id,
        reviewerId: reviewer.id,
        authorId,
        runId: queued.runId,
      },
      item.id,
    );

    return { peerReviewRunId: queued.runId };
  }

  submitPeerReview(
    itemId: string,
    reviewerId: string,
    verdict: PeerReviewVerdict,
    comment: string,
  ): {
    item: BoardItem;
    escalated?: boolean;
    divergence?: BoardItem;
    rerunId?: string;
    mergeConflict?: boolean;
  } {
    if (verdict !== "approve" && verdict !== "changes" && verdict !== "escalate") {
      throw new KernelError(`Invalid peer review verdict: ${String(verdict)}`, 400, "INVALID_VERDICT");
    }
    const existing = this.board.getItem(itemId);
    if (!existing) {
      throw new KernelError(`Board item not found: ${itemId}`, 400, "ITEM_NOT_FOUND");
    }
    if (existing.ownerState !== "reviewing") {
      throw new KernelError(
        `Slice ${itemId} is not awaiting review (current ownerState=${existing.ownerState}).`,
        409,
        "ITEM_NOT_REVIEWING",
      );
    }

    if (verdict === "escalate") {
      const rejectionCount = Number(existing.payload.rejectionCount ?? 0);
      const escalateComment = comment || "复核成员判断存在分歧，请人类拍板。";
      this.recordEscalatedReview(existing, reviewerId, "escalate", escalateComment, rejectionCount);
      return this.escalateReviewToHuman(this.board.getItem(itemId)!, reviewerId, escalateComment, rejectionCount);
    }

    if (verdict === "approve") {
      const merge = this.worktree.mergeWorktree(existing, this.runtime.getWorkspaceDir());
      if (merge.conflict) {
        return { item: this.board.getItem(itemId)!, mergeConflict: true };
      }
      const reviewed = this.board.reviewItem(itemId, "approve", comment, reviewerId);
      return { item: reviewed.item };
    }

    // verdict === "changes"
    const prevRejections = Number(existing.payload.rejectionCount ?? 0);
    const nextRejections = prevRejections + 1;
    if (nextRejections >= this.config.maxRejectionsBeforeEscalate) {
      this.recordEscalatedReview(existing, reviewerId, "changes", comment, nextRejections);
      return this.escalateReviewToHuman(
        this.board.getItem(itemId)!,
        reviewerId,
        `已连续被打回 ${nextRejections} 次（最新意见：${comment || "无补充说明"}），自动升级为分歧等待人类拍板。`,
        nextRejections,
      );
    }

    this.board.amendItem({
      itemId,
      actor: reviewerId,
      payloadPatch: { rejectionCount: nextRejections },
      reason: "peer-review:changes",
    });
    const reviewed = this.board.reviewItem(itemId, "changes", comment, reviewerId, {
      rejectionCount: nextRejections,
    });

    let rerunId: string | undefined;
    if (reviewed.previousOwner && !this.budget.isExhausted()) {
      const ownerAgent = this.runtime.getAgent(reviewed.previousOwner);
      if (ownerAgent) {
        const prompt = [
          `Your submission for [${reviewed.item.id}] "${reviewed.item.title}" received change requests from peer reviewer ${reviewerId}:`,
          comment || "(No detailed comment provided; please inspect the slice and revise.)",
          `Please address the feedback and call \`keel submit "<summary>"\` when ready.`,
        ].join("\n\n");
        const queued = this.runtime.enqueueRun(reviewed.previousOwner, prompt, {
          sliceId: reviewed.item.id,
          purpose: "task",
          skipReview: this.resolveItemAutonomy(reviewed.item).review === "none",
          requireSubmission: true,
        });
        rerunId = queued.runId;
      }
    }

    return { item: reviewed.item, rerunId };
  }

  private recordEscalatedReview(
    item: BoardItem,
    reviewerId: string,
    verdict: "changes" | "escalate",
    comment: string,
    rejectionCount: number,
  ): void {
    this.board.amendItem({
      itemId: item.id,
      actor: reviewerId,
      payloadPatch: {
        rejectionCount,
        lastReview: {
          verdict,
          comment,
          by: reviewerId,
          at: new Date().toISOString(),
          escalated: true,
        },
      },
      reason: verdict === "escalate" ? "peer-review:escalate" : "peer-review:rejection-threshold",
    });
    this.board.appendEvent(
      reviewerId,
      "item.reviewed",
      {
        verdict,
        comment,
        previousOwner: item.owner,
        by: reviewerId,
        rejectionCount,
        escalated: true,
      },
      item.id,
    );
  }

  private escalateReviewToHuman(
    item: BoardItem,
    reviewerId: string,
    reason: string,
    rejectionCount: number,
  ): { item: BoardItem; escalated: true; divergence: BoardItem } {
    const authorId = item.owner ?? "member";
    const lastSubmission = item.payload.lastSubmission as { summary?: string } | undefined;
    const divergence = this.board.openDivergence(
      reviewerId,
      `复核升级：${item.title}`,
      reason,
      [
        {
          id: "opt-accept",
          proposedBy: authorId,
          label: `采纳 ${authorId} 当前提交`,
          rationale: lastSubmission?.summary ?? "按原提交方案通过",
        },
        {
          id: "opt-revise",
          proposedBy: reviewerId,
          label: `按 ${reviewerId} 复核意见修改`,
          rationale: reason,
        },
      ],
      {
        refItemId: item.id,
        reason: "peer_review_escalated",
        rejectionCount,
        reviewerId,
        links: { derivedFrom: [item.id] },
      },
    );
    return { item, escalated: true, divergence };
  }

  applyEscalatedDivergenceDecision(
    divergence: BoardItem<DivergencePayload>,
    input: SovereignDecisionInput,
  ): {
    refItem?: BoardItem | null;
    rerunId?: string;
    dispatchedAgentId?: string;
    mergeConflict?: boolean;
  } {
    if (input.action !== "adopt") {
      return {};
    }
    if (divergence.payload.reason !== "peer_review_escalated") {
      return {};
    }
    const refItemId =
      typeof divergence.payload.refItemId === "string" && divergence.payload.refItemId.trim().length > 0
        ? divergence.payload.refItemId.trim()
        : null;
    if (!refItemId) {
      return {};
    }
    const refItem = this.board.getItem(refItemId);
    if (!refItem || refItem.status === "resolved" || refItem.ownerState !== "reviewing") {
      return { refItem };
    }

    const actor = input.actor ?? "human-owner";
    const chosenOption = divergence.payload.options.find((opt) => opt.id === input.chosenOptionId);
    const note = input.note?.trim() || chosenOption?.rationale || "";

    // Option 1: Adopt current submission -> merge worktree first, then mark reviewed/approved & resolved.
    if (input.chosenOptionId === "opt-accept") {
      const merge = this.worktree.mergeWorktree(refItem, this.runtime.getWorkspaceDir());
      if (merge.conflict) {
        return { refItem: this.board.getItem(refItemId), mergeConflict: true };
      }
      const reviewed = this.board.reviewItem(
        refItemId,
        "approve",
        note || `人类在决策剧场拍板采纳当前提交（分歧 ${divergence.id}）`,
        actor,
      );
      return { refItem: reviewed.item };
    }

    // Option 2: Request changes (opt-revise) or reassign if a different valid member proposed the chosen option.
    const proposedBy = chosenOption?.proposedBy;
    const isReassignToOtherMember =
      input.chosenOptionId !== "opt-revise" &&
      typeof proposedBy === "string" &&
      proposedBy.length > 0 &&
      proposedBy !== refItem.owner &&
      Boolean(this.runtime.getAgent(proposedBy)) &&
      this.runtime.getAgent(proposedBy)?.role === "member";

    // Reset rejection counter so the next cycle starts fresh after human intervention.
    this.board.amendItem({
      itemId: refItemId,
      actor,
      payloadPatch: { rejectionCount: 0 },
      reason: "sovereign:reset-rejection-count",
    });

    const feedback = note || `请按决策剧场拍板方案（${chosenOption?.label ?? input.chosenOptionId ?? "修订"}）修改并重新提交。`;

    if (isReassignToOtherMember && proposedBy) {
      this.board.reviewItem(refItemId, "changes", feedback, actor);
      this.board.releaseOwner(refItemId, actor, "idle");
      if (!this.budget.isExhausted()) {
        const prompt = [
          `Human sovereign resolved divergence [${divergence.id}] for task [${refItem.id}] "${refItem.title}" and assigned revision to you:`,
          feedback,
          `Please implement the chosen direction and submit via \`keel submit "<summary>"\`.`,
        ].join("\n\n");
        const assigned = this.runtime.assignItem(refItemId, proposedBy, { prompt });
        return { refItem: assigned.item, rerunId: assigned.runId, dispatchedAgentId: proposedBy };
      }
      return { refItem: this.board.getItem(refItemId) };
    }

    const reviewed = this.board.reviewItem(refItemId, "changes", feedback, actor);
    let rerunId: string | undefined;
    let dispatchedAgentId: string | undefined;
    if (reviewed.previousOwner && !this.budget.isExhausted()) {
      const ownerAgent = this.runtime.getAgent(reviewed.previousOwner);
      if (ownerAgent) {
        const prompt = [
          `Human sovereign resolved divergence [${divergence.id}] for [${reviewed.item.id}] "${reviewed.item.title}" with change requests:`,
          feedback,
          `Please address the feedback and call \`keel submit "<summary>"\` when ready.`,
        ].join("\n\n");
        const queued = this.runtime.enqueueRun(reviewed.previousOwner, prompt, {
          sliceId: reviewed.item.id,
          purpose: "task",
          skipReview: this.resolveItemAutonomy(reviewed.item).review === "none",
          requireSubmission: true,
        });
        rerunId = queued.runId;
        dispatchedAgentId = reviewed.previousOwner;
      }
    }
    return { refItem: reviewed.item, rerunId, dispatchedAgentId };
  }

  claimItemForAgent(
    itemId: string,
    agentId: string,
    reason?: string,
    options: { autoStart?: boolean; self?: boolean } = {},
  ): { item: BoardItem; runId?: string; queued?: boolean } {
    const existing = this.board.getItem(itemId);
    if (!existing) {
      throw new KernelError(`Board item not found: ${itemId}`, 400, "ITEM_NOT_FOUND");
    }
    if (existing.owner && existing.owner !== agentId) {
      this.board.appendEvent(
        agentId,
        "claim.contested",
        {
          itemId,
          currentOwner: existing.owner,
          reason: reason ?? null,
        },
        itemId,
      );
      throw new KernelError(
        `Slice ${itemId} is already owned by ${existing.owner} (${existing.ownerState}).`,
        409,
        "SLICE_ALREADY_OWNED",
      );
    }

    if (options.autoStart !== false) {
      this.budget.assertWithinBudget();
    }

    const claimed = this.board.claimOwner(itemId, agentId, "editing", {
      self: options.self ?? true,
      reason,
    });

    if (options.autoStart !== false) {
      const policy = this.resolveItemAutonomy(claimed);
      const effectivePrompt = `You claimed task [${claimed.id}] "${claimed.title}". ${claimed.summary} When finished, submit your summary via \`keel submit "<summary>"\`.`;
      try {
        const queued = this.runtime.enqueueRun(agentId, effectivePrompt, {
          sliceId: claimed.id,
          purpose: "task",
          skipReview: policy.review === "none",
          requireSubmission: true,
        });
        return { item: claimed, runId: queued.runId, queued: queued.queued };
      } catch (err) {
        if (!existing.owner) {
          this.board.releaseOwner(claimed.id, "tianqing-secretary", "idle");
        }
        throw err;
      }
    }

    return { item: claimed };
  }

  scheduleSwarmCheck(): void {
    if (!this.config.enabled || this.disposed || this.swarmTimer) {
      return;
    }
    this.swarmTimer = setTimeout(() => {
      this.swarmTimer = null;
      this.triggerSwarmOffers();
    }, 50);
    this.swarmTimer.unref?.();
  }

  private scheduleNextSwarmRecheck(delayMs: number): void {
    if (!this.config.enabled || this.disposed || this.budget.isExhausted()) {
      return;
    }
    if (this.swarmRecheckTimer) {
      clearTimeout(this.swarmRecheckTimer);
      this.swarmRecheckTimer = null;
    }
    const clamped = Math.max(50, Math.min(delayMs, 3_600_000));
    this.swarmRecheckTimer = setTimeout(() => {
      this.swarmRecheckTimer = null;
      this.triggerSwarmOffers();
    }, clamped);
    this.swarmRecheckTimer.unref?.();
  }

  triggerSwarmOffers(): number {
    if (!this.config.enabled || this.disposed || this.budget.isExhausted()) {
      return 0;
    }
    const claimable = this.listSelfClaimableItems();
    if (claimable.length === 0) {
      if (this.swarmRecheckTimer) {
        clearTimeout(this.swarmRecheckTimer);
        this.swarmRecheckTimer = null;
      }
      return 0;
    }
    const itemIds = claimable.map((c) => c.id);
    const claimableKey = itemIds.slice().sort().join(",");
    const now = Date.now();
    const cooldownMs = Math.max(0, this.config.swarmCooldownMs);
    const reofferMs = Math.max(cooldownMs, this.config.swarmReofferMs);

    const idleMembers = this.runtime
      .listAgents()
      .filter((a) => a.role === "member" && a.status === "idle" && (a.queueLength ?? 0) === 0);

    let offeredCount = 0;
    let nextWaitMs: number | null = null;
    const recordNextWait = (ms: number): void => {
      const safe = Math.max(50, ms);
      if (nextWaitMs === null || safe < nextWaitMs) {
        nextWaitMs = safe;
      }
    };

    for (const member of idleMembers) {
      if (this.budget.isExhausted()) {
        break;
      }
      const prev = this.lastOfferByAgent.get(member.id);
      if (prev) {
        const elapsed = now - prev.at;
        const requiredWait = prev.claimableKey === claimableKey ? reofferMs : cooldownMs;
        if (elapsed < requiredWait) {
          recordNextWait(requiredWait - elapsed);
          continue;
        }
      }

      const cardLines = claimable
        .map((c) => `- [${c.id}] ${c.title}: ${c.summary}`)
        .join("\n");
      const prompt = [
        "The shared blackboard currently has self-claimable tasks available:",
        cardLines,
        "",
        'If you want to take one, run: keel claim <itemId> "<short reason>"',
        "You may choose the task that best fits your capabilities, or choose not to claim any task right now.",
      ].join("\n");

      try {
        const queued = this.runtime.enqueueRun(member.id, prompt, {
          purpose: "swarm_offer",
          timeoutMs: this.config.swarmOfferTimeoutMs,
          useWorktree: false,
          requireSubmission: false,
        });
        this.lastOfferByAgent.set(member.id, { at: now, claimableKey });
        recordNextWait(reofferMs);
        this.board.appendEvent(
          "tianqing-secretary",
          "swarm.offered",
          {
            agentId: member.id,
            runId: queued.runId,
            itemIds,
          },
          null,
        );
        offeredCount += 1;
      } catch {
        // e.g. budget exhausted mid-loop
        break;
      }
    }

    if (nextWaitMs !== null) {
      this.scheduleNextSwarmRecheck(nextWaitMs);
    }

    return offeredCount;
  }
}
