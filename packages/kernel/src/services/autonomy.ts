import type { DatabaseSync } from "node:sqlite";
import type { AutonomyConfig, BoardItem, ConflictEscalationOption, DivergencePayload, ItemAutonomy, ReviewPolicy } from "@keel/shared";
import { DEFAULT_AUTONOMY_CONFIG } from "../config/agents.ts";
import { KernelError } from "../infrastructure/errors.ts";
import type { BlackboardService } from "./blackboard.ts";
import type { BudgetService } from "./budget.ts";
import type { KernelEventBus } from "./event-bus.ts";
import type { RuntimeService } from "./runtime.ts";
import type { WorktreeService } from "./worktree.ts";
import type { AutonomyContext, ItemPolicy } from "./autonomy/context.ts";
import { ClaimService } from "./autonomy/claims.ts";
import { handleTaskFailure } from "./autonomy/cascade.ts";
import { ConflictService } from "./autonomy/conflicts.ts";
import { RecommendationService } from "./autonomy/recommendations.ts";
import { ReviewService } from "./autonomy/reviews.ts";

export { extractJsonFromText } from "./autonomy/model-response.ts";

const VALID_CONFLICT_ESCALATIONS = new Set<ConflictEscalationOption>(["human", "peer_arbiter", "all_vote"]);

function normalizeConflictEscalation(raw: unknown): ConflictEscalationOption[] {
  if (!Array.isArray(raw)) {
    throw new KernelError(
      "conflictEscalation must be an array of escalation options (human, peer_arbiter, all_vote).",
      400,
      "INVALID_CONFLICT_ESCALATION",
    );
  }
  const seen = new Set<ConflictEscalationOption>();
  const result: ConflictEscalationOption[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || !VALID_CONFLICT_ESCALATIONS.has(item as ConflictEscalationOption)) {
      throw new KernelError(
        `Invalid conflictEscalation option: ${String(item)}. Expected one of: human, peer_arbiter, all_vote.`,
        400,
        "INVALID_CONFLICT_ESCALATION",
      );
    }
    const opt = item as ConflictEscalationOption;
    if (!seen.has(opt)) {
      seen.add(opt);
      result.push(opt);
    }
  }
  return result;
}

export class AutonomyService {
  private readonly board: BlackboardService;
  private readonly bus: KernelEventBus;
  private readonly budget: BudgetService;
  private config: AutonomyConfig;
  private readonly unsubscribers: Array<() => void> = [];
  private disposed = false;
  random: () => number = Math.random;
  readonly claims: ClaimService;
  readonly conflicts: ConflictService;
  readonly reviews: ReviewService;
  readonly listSelfClaimableItems;
  readonly claimItemForAgent;
  readonly scheduleSwarmCheck;
  readonly triggerSwarmOffers;
  readonly recordBid;
  readonly allocateBids;
  readonly recommendAssignees;
  readonly submitRun;
  readonly submitPeerReview;
  readonly applyEscalatedDivergenceDecision;

  constructor(
    db: DatabaseSync,
    board: BlackboardService,
    bus: KernelEventBus,
    runtime: RuntimeService,
    budget: BudgetService,
    worktree: WorktreeService,
    config: Partial<AutonomyConfig> = {},
  ) {
    this.board = board;
    this.bus = bus;
    this.budget = budget;
    this.config = {
      ...DEFAULT_AUTONOMY_CONFIG,
      ...config,
      conflictEscalation:
        config.conflictEscalation !== undefined
          ? normalizeConflictEscalation(config.conflictEscalation)
          : [...DEFAULT_AUTONOMY_CONFIG.conflictEscalation],
    };
    const service = this;
    const context: AutonomyContext = {
      db, board, runtime, budget, worktree,
      get config() { return service.config; },
      get disposed() { return service.disposed; },
      random: () => service.random(),
      resumeReview: (item) => service.reviews.resumeReview(item),
      resumeBudgetRevisions: () => service.reviews.resumeBudgetRevisions(),
      requestTransferDecision: (item, reason, hasSubmission) => service.reviews.requestTransferDecision(item, reason, hasSubmission),
      resolveItemAutonomy: (item) => service.resolveItemAutonomy(item),
    };
    const recommendations = new RecommendationService(context);
    this.claims = new ClaimService(context, recommendations);
    this.conflicts = new ConflictService(context);
    this.reviews = new ReviewService(context);
    this.listSelfClaimableItems = this.claims.listSelfClaimableItems.bind(this.claims);
    this.claimItemForAgent = this.claims.claimItemForAgent.bind(this.claims);
    this.scheduleSwarmCheck = this.claims.scheduleSwarmCheck.bind(this.claims);
    this.triggerSwarmOffers = this.claims.triggerSwarmOffers.bind(this.claims);
    this.recordBid = this.claims.recordBid.bind(this.claims);
    this.allocateBids = this.claims.allocateBids.bind(this.claims);
    this.recommendAssignees = recommendations.recommendAssignees.bind(recommendations);
    this.submitRun = this.reviews.submitRun.bind(this.reviews);
    this.submitPeerReview = this.reviews.submitPeerReview.bind(this.reviews);
    this.applyEscalatedDivergenceDecision = this.reviews.applyEscalatedDivergenceDecision.bind(this.reviews);
    this.attachListeners(context);
  }

  getConfig(): AutonomyConfig {
    return {
      ...this.config,
      conflictEscalation: [...this.config.conflictEscalation],
      reviewerCostRank: [...this.config.reviewerCostRank],
      selfCheckAdapters: [...this.config.selfCheckAdapters],
      acceptanceFallbackAgents: [...this.config.acceptanceFallbackAgents],
    };
  }

  updateConfig(patch: Partial<AutonomyConfig>): AutonomyConfig {
    const nextConflictEscalation =
      patch.conflictEscalation !== undefined
        ? normalizeConflictEscalation(patch.conflictEscalation)
        : this.config.conflictEscalation;
    const nextCostRank =
      patch.reviewerCostRank !== undefined
        ? (Array.isArray(patch.reviewerCostRank) ? patch.reviewerCostRank.filter((id) => typeof id === "string") : [])
        : this.config.reviewerCostRank;
    const nextSelfCheck =
      patch.selfCheckAdapters !== undefined
        ? (Array.isArray(patch.selfCheckAdapters) ? patch.selfCheckAdapters.filter((id) => typeof id === "string") : [])
        : this.config.selfCheckAdapters;
    const nextFallback =
      patch.acceptanceFallbackAgents !== undefined
        ? (Array.isArray(patch.acceptanceFallbackAgents)
          ? patch.acceptanceFallbackAgents.filter((id) => typeof id === "string")
          : [])
        : this.config.acceptanceFallbackAgents;
    const rate = Number(patch.reviewSpotCheckRate ?? this.config.reviewSpotCheckRate);
    this.config = {
      ...this.config,
      ...patch,
      conflictEscalation: nextConflictEscalation,
      reviewerCostRank: nextCostRank,
      selfCheckAdapters: nextSelfCheck,
      acceptanceFallbackAgents: nextFallback,
      reviewSpotCheckRate: Number.isFinite(rate) ? Math.min(1, Math.max(0, rate)) : 0,
    };
    if (this.config.enabled) {
      this.scheduleSwarmCheck();
    } else {
      this.claims.stopRechecks();
    }
    return this.getConfig();
  }

  dispose(): void {
    this.disposed = true;
    this.claims.dispose();
    for (const unsub of this.unsubscribers) unsub();
    this.unsubscribers.length = 0;
  }

  private attachListeners(context: AutonomyContext): void {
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

    this.unsubscribers.push(
      this.bus.subscribe("divergence.opened", (event) => {
        if (!this.config.enabled || this.disposed || !event.refId) return;
        const divergence = this.board.getItem(event.refId) as BoardItem<DivergencePayload> | null;
        if (divergence && divergence.zone === "divergences" && divergence.payload.reason === "worktree_merge_conflict") {
          this.conflicts.handleMergeConflictOpened(divergence);
        }
      }),
      this.bus.subscribe("worktree.merged", (event) => {
        if (!this.config.enabled || this.disposed) return;
        const itemId = typeof event.payload.itemId === "string" ? event.payload.itemId : event.refId;
        if (itemId) {
          this.conflicts.resolveMergeConflictsOnMerged(itemId);
        }
      }),
      this.bus.subscribe("run.finished", (event) => {
        if (!this.config.enabled || this.disposed || !event.refId) return;
        const runId = typeof event.payload.runId === "string" ? event.payload.runId : null;
        const state = typeof event.payload.state === "string" ? event.payload.state : "";
        if (!runId || state === "cancelled") return;
        const item = this.board.getItem(event.refId);
        if (!item || item.payload.activeConflictRunId !== runId) return;
        if (event.payload.ok === false || event.payload.submitted === false) {
          const divId =
            typeof item.payload.activeConflictDivergenceId === "string" ? item.payload.activeConflictDivergenceId : null;
          const divergence = divId ? (this.board.getItem(divId) as BoardItem<DivergencePayload> | null) : null;
          if (divergence && divergence.status === "active") {
            this.conflicts.escalateMergeConflict(
              item,
              divergence,
              `成员 ${event.actor} 处理合并冲突的运行未提交或失败（state=${state || "failed"}）。`,
            );
          }
        }
      }),
      this.bus.subscribe("run.finished", (event) => {
        if (this.disposed || !event.refId || event.payload.state === "cancelled") return;
        if (!this.config.enabled && !event.payload.interrupted) return;
        handleTaskFailure(context, event);
        if (event.payload.purpose === "self_check" && event.payload.interrupted) {
          const item = this.board.getItem(event.refId);
          if (item?.status !== "active" || item.ownerState !== "reviewing") return;
          if (!this.config.enabled || this.budget.isExhausted()) {
            this.reviews.stallReview(item, "自查因重启中断，请人工审核。");
            return;
          }
          const submission = item.payload.lastSubmission as { summary?: string } | undefined;
          context.runtime.trackBackground(
            this.reviews.continueToReview(item, event.actor, submission?.summary ?? "", this.resolveItemAutonomy(item).reviewer)
              .catch((error) => this.reviews.reportBackgroundFailure(item.id, error)));
          return;
        }
        if (event.payload.purpose !== "review") return;
        const runId = typeof event.payload.runId === "string" ? event.payload.runId : null;
        if (!runId) return;
        const reason =
          event.payload.ok === false
            ? `审核运行失败：${typeof event.payload.error === "string" ? event.payload.error.slice(0, 200) : "unknown"}`
            : "审核运行结束了，但没有用 keel review 给出结论";
        this.reviews.handleReviewRunFinished(event.refId, runId, event.actor, reason, event.payload);
      }),
      this.bus.subscribe("review.check_interrupted", (event) => {
        if (this.disposed || !event.refId) return;
        this.reviews.resumeAcceptanceCheck(event.refId);
      }),
      this.bus.subscribe("task.blocked", (event) => {
        if (!this.config.enabled || this.disposed || !event.refId) return;
        if (event.actor === "tianqing-secretary") return;
        const item = this.board.getItem(event.refId);
        const divId =
          typeof item?.payload.activeConflictDivergenceId === "string" ? item.payload.activeConflictDivergenceId : null;
        if (!item || !divId) return;
        const divergence = this.board.getItem(divId) as BoardItem<DivergencePayload> | null;
        if (divergence && divergence.status === "active") {
          const reason = typeof event.payload.reason === "string" ? event.payload.reason : "成员标记阻塞";
          this.conflicts.escalateMergeConflict(item, divergence, `成员 ${event.actor} 在解决合并冲突时标记阻塞：${reason}`);
        }
      }),
    );
  }

  resolveItemAutonomy(item: BoardItem): ItemPolicy {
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
}
