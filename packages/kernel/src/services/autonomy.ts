import { spawn } from "node:child_process";
import type { DatabaseSync } from "node:sqlite";
import type {
  AgentDescriptor,
  AutonomyConfig,
  BoardItem,
  ConflictEscalationOption,
  DivergencePayload,
  ItemAutonomy,
  PeerReviewVerdict,
  RecommendCandidate,
  RecommendResult,
  ReviewPolicy,
  SovereignDecisionInput,
} from "@keel/shared";
import { DEFAULT_AUTONOMY_CONFIG, DEFAULT_REVIEWER_ADAPTER_COST } from "../config/agents.ts";
import { KernelError } from "../infrastructure/errors.ts";
import type { BlackboardService } from "./blackboard.ts";
import type { BudgetService } from "./budget.ts";
import type { KernelEventBus } from "./event-bus.ts";
import type { RuntimeService } from "./runtime.ts";
import type { WorktreeService } from "./worktree.ts";

/** Review runs that fail or end without a verdict before the card is escalated / recorded as stalled. */
const MAX_REVIEW_RUN_FAILURES = 3;
const ACCEPTANCE_TIMEOUT_MS = 120_000;

/** Run a card's acceptance command (set by whoever created the card) in a throwaway checkout. */
function runAcceptanceCommand(
  command: string,
  cwd: string,
  timeoutMs: number,
): Promise<{ passed: boolean; exitCode: number | null; output: string }> {
  return new Promise((resolve) => {
    const child = spawn(command, { cwd, shell: true, windowsHide: true });
    let output = "";
    const append = (chunk: unknown): void => {
      output = (output + String(chunk)).slice(-20_000);
    };
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ passed: false, exitCode: null, output: `${output}${err.message}` });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ passed: code === 0, exitCode: code, output });
    });
  });
}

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
  private readonly lastOfferByAgent = new Map<string, { at: number; itemIds: ReadonlySet<string> }>();
  private swarmTimer: ReturnType<typeof setTimeout> | null = null;
  private swarmRecheckTimer: ReturnType<typeof setTimeout> | null = null;
  private bidTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly bids = new Map<string, Array<{ agentId: string; reason: string; at: number }>>();
  private allocating = false;
  private disposed = false;

  /** Random source for spot checks; tests replace it. */
  random: () => number = Math.random;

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
    this.config = {
      ...DEFAULT_AUTONOMY_CONFIG,
      ...config,
      conflictEscalation:
        config.conflictEscalation !== undefined
          ? normalizeConflictEscalation(config.conflictEscalation)
          : [...DEFAULT_AUTONOMY_CONFIG.conflictEscalation],
    };
    this.attachListeners();
  }

  getConfig(): AutonomyConfig {
    return {
      ...this.config,
      conflictEscalation: [...this.config.conflictEscalation],
      reviewerCostRank: [...this.config.reviewerCostRank],
      selfCheckAdapters: [...this.config.selfCheckAdapters],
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
    const rate = Number(patch.reviewSpotCheckRate ?? this.config.reviewSpotCheckRate);
    this.config = {
      ...this.config,
      ...patch,
      conflictEscalation: nextConflictEscalation,
      reviewerCostRank: nextCostRank,
      selfCheckAdapters: nextSelfCheck,
      reviewSpotCheckRate: Number.isFinite(rate) ? Math.min(1, Math.max(0, rate)) : 0,
    };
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
    if (this.bidTimer) {
      clearTimeout(this.bidTimer);
      this.bidTimer = null;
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

    this.unsubscribers.push(
      this.bus.subscribe("divergence.opened", (event) => {
        if (!this.config.enabled || this.disposed || !event.refId) return;
        const divergence = this.board.getItem(event.refId) as BoardItem<DivergencePayload> | null;
        if (divergence && divergence.zone === "divergences" && divergence.payload.reason === "worktree_merge_conflict") {
          this.handleMergeConflictOpened(divergence);
        }
      }),
      this.bus.subscribe("worktree.merged", (event) => {
        if (!this.config.enabled || this.disposed) return;
        const itemId = typeof event.payload.itemId === "string" ? event.payload.itemId : event.refId;
        if (itemId) {
          this.resolveMergeConflictsOnMerged(itemId);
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
            this.escalateMergeConflict(
              item,
              divergence,
              `成员 ${event.actor} 处理合并冲突的运行未提交或失败（state=${state || "failed"}）。`,
            );
          }
        }
      }),
      this.bus.subscribe("run.finished", (event) => {
        if (!this.config.enabled || this.disposed || !event.refId) return;
        if (event.payload.purpose !== "review" || event.payload.state === "cancelled") return;
        const runId = typeof event.payload.runId === "string" ? event.payload.runId : null;
        if (!runId) return;
        const reason =
          event.payload.ok === false
            ? `复核运行失败：${typeof event.payload.error === "string" ? event.payload.error.slice(0, 200) : "unknown"}`
            : "复核运行结束了，但没有用 keel review 给出结论";
        this.handleReviewRunFinished(event.refId, runId, event.actor, reason);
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
          this.escalateMergeConflict(item, divergence, `成员 ${event.actor} 在解决合并冲突时标记阻塞：${reason}`);
        }
      }),
    );
  }

  private findLatestOwnerForConflict(item: BoardItem): string | null {
    if (item.owner && this.runtime.getAgent(item.owner)?.role === "member") {
      return item.owner;
    }
    const lastSub = item.payload.lastSubmission as { by?: unknown } | undefined;
    if (typeof lastSub?.by === "string" && this.runtime.getAgent(lastSub.by)?.role === "member") {
      return lastSub.by;
    }
    const claimed = this.board
      .listEvents()
      .findLast((evt) => evt.kind === "owner.claimed" && evt.refId === item.id);
    const ownerFromLedger = typeof claimed?.payload.owner === "string" ? claimed.payload.owner : claimed?.actor;
    if (ownerFromLedger && this.runtime.getAgent(ownerFromLedger)?.role === "member") {
      return ownerFromLedger;
    }
    return null;
  }

  private handleMergeConflictOpened(divergence: BoardItem<DivergencePayload>): void {
    const refItemId = typeof divergence.payload.refItemId === "string" ? divergence.payload.refItemId : null;
    if (!refItemId) return;
    const item = this.board.getItem(refItemId);
    if (!item || item.status !== "active") return;

    const ownerId = this.findLatestOwnerForConflict(item);
    const prevAttempts = Number(item.payload.conflictAttempts ?? 0);
    const maxAttempts = Math.max(1, this.config.maxRejectionsBeforeEscalate);

    if (!ownerId) {
      this.escalateMergeConflict(item, divergence, "找不到该卡最近的成员持有人，无法自动唤醒解决合并冲突。");
      return;
    }
    if (prevAttempts >= maxAttempts) {
      this.escalateMergeConflict(
        item,
        divergence,
        `合并冲突已尝试由成员自行解决 ${prevAttempts} 次仍未合回，达到上限。`,
      );
      return;
    }
    if (this.budget.isExhausted()) {
      this.escalateMergeConflict(item, divergence, "预算已耗尽，无法自动唤醒成员解决合并冲突。");
      return;
    }

    const targetBranch =
      typeof divergence.payload.targetBranch === "string" && divergence.payload.targetBranch.trim().length > 0
        ? divergence.payload.targetBranch.trim()
        : this.worktree.getConfig().targetBranch?.trim() || "main";
    const conflictFiles = Array.isArray(divergence.payload.conflictFiles)
      ? divergence.payload.conflictFiles.map(String)
      : [];
    const fileList = conflictFiles.length > 0 ? conflictFiles.join(", ") : "(see git status)";
    const escalationHint = this.config.conflictEscalation.includes("human")
      ? '若确实存在无法自行裁决的冲突，可使用 keel block "<原因>" 阻塞并升级给用户拍板。'
      : "当前未开启任何冲突退路，请务必在工作副本中自行解决冲突并重新提交。";

    const prompt = [
      `任务 [${item.id}]「${item.title}」合并到主分支 ${targetBranch} 时发生合并冲突（涉及文件：${fileList}）。`,
      `请在当前保留的工作副本中拉取/合并最新本地 ${targetBranch} 分支（如执行 git merge --no-edit ${targetBranch}），保留主线已有改动与本卡改动，解决冲突并完成 Git 合并提交。`,
      `运行本卡验收通过后，请用 keel submit "<简明总结>" 重新提交，随后照常进入复核流程。`,
      escalationHint,
    ].join("\n");

    const nextAttempts = prevAttempts + 1;
    this.board.claimOwner(item.id, ownerId, "editing", { reason: "merge-conflict-auto-resolve" });
    let queuedRunId: string;
    try {
      const queued = this.runtime.enqueueRun(ownerId, prompt, {
        sliceId: item.id,
        purpose: "task",
        useWorktree: true,
        requireSubmission: true,
      });
      queuedRunId = queued.runId;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.board.flagBlocked(item.id, "tianqing-secretary", `自动唤醒 ${ownerId} 解决合并冲突失败：${msg}`);
      this.escalateMergeConflict(item, divergence, `自动唤醒成员 ${ownerId} 失败：${msg}`);
      return;
    }

    this.board.amendItem({
      itemId: item.id,
      actor: "tianqing-secretary",
      payloadPatch: {
        activeConflictDivergenceId: divergence.id,
        activeConflictRunId: queuedRunId,
        conflictAttempts: nextAttempts,
      },
      reason: "conflict:auto_wake_owner",
    });
    this.board.amendItem({
      itemId: divergence.id,
      actor: "tianqing-secretary",
      payloadPatch: {
        autoWokeOwner: ownerId,
        conflictAttempt: nextAttempts,
        conflictRunId: queuedRunId,
      },
      reason: "conflict:auto_wake_owner",
    });
  }

  private resolveMergeConflictsOnMerged(itemId: string): void {
    const item = this.board.getItem(itemId);
    const activeConflicts = this.board
      .listItems({ zone: "divergences", status: "active" })
      .filter(
        (div) =>
          div.payload.reason === "worktree_merge_conflict" && div.payload.refItemId === itemId,
      ) as Array<BoardItem<DivergencePayload>>;
    if (activeConflicts.length === 0) return;

    const lastSub = item?.payload.lastSubmission as { by?: unknown } | undefined;
    const resolvedBy =
      (typeof lastSub?.by === "string" && lastSub.by) ||
      (item?.owner && item.owner) ||
      "tianqing-secretary";
    const decidedAt = new Date().toISOString();

    for (const div of activeConflicts) {
      const resolution = {
        action: "adopt" as const,
        decidedBy: resolvedBy,
        chosenOptionId: "opt-rework",
        note: `成员 ${resolvedBy} 已在最新主线上解决合并冲突并成功合回。`,
        decidedAt,
        resolutionPath: "member_self" as const,
      };
      this.board.amendItem({
        itemId: div.id,
        actor: resolvedBy,
        status: "resolved",
        payloadPatch: { resolution },
        reason: "conflict:resolved_by_member",
      });
      this.db
        .prepare(`UPDATE briefings SET status = 'handled' WHERE ref_item_id = ?`)
        .run(div.id);
      this.board.appendEvent(
        resolvedBy,
        "divergence.resolved",
        { ...resolution, divergenceId: div.id, refItemId: itemId },
        div.id,
      );
    }

    if (item) {
      this.board.amendItem({
        itemId: item.id,
        actor: "tianqing-secretary",
        payloadPatch: {
          activeConflictDivergenceId: null,
          activeConflictRunId: null,
          conflictAttempts: 0,
        },
        reason: "conflict:resolved_by_member",
      });
    }
  }

  private escalateMergeConflict(
    item: BoardItem,
    divergence: BoardItem<DivergencePayload>,
    reason: string,
  ): void {
    const canEscalateToHuman = this.config.conflictEscalation.includes("human");
    if (canEscalateToHuman) {
      this.board.amendItem({
        itemId: item.id,
        actor: "tianqing-secretary",
        payloadPatch: { activeConflictRunId: null },
        reason: "conflict:escalated_to_human",
      });
      this.board.amendItem({
        itemId: divergence.id,
        actor: "tianqing-secretary",
        payloadPatch: {
          escalationPath: "human",
          escalationReason: reason,
        },
        reason: "conflict:escalated_to_human",
      });
      this.board.flagHighlight(
        item.id,
        "tianqing-secretary",
        `合并冲突未能由成员自动解决，已按冲突退路（上诉给人）升级等待拍板：${reason}`,
      );
      return;
    }

    // No active fallback configured (e.g. conflictEscalation: [] or only reserved options):
    // do not escalate to human; mark card as blocked/stalled with no escalation path.
    this.board.amendItem({
      itemId: item.id,
      actor: "tianqing-secretary",
      payloadPatch: {
        activeConflictRunId: null,
        conflictExhausted: true,
        conflictEscalationPath: "none",
      },
      reason: "conflict:no_escalation",
    });
    this.board.amendItem({
      itemId: divergence.id,
      actor: "tianqing-secretary",
      payloadPatch: {
        escalationPath: "none",
        escalationReason: reason,
        configuredEscalation: [...this.config.conflictEscalation],
      },
      reason: "conflict:no_escalation",
    });
    this.db
      .prepare(`UPDATE briefings SET status = 'handled' WHERE ref_item_id = ?`)
      .run(divergence.id);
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

  private pickPeerReviewer(
    authorId: string,
    preferredReviewer?: string,
    exclude: ReadonlySet<string> = new Set(),
  ): AgentDescriptor | null {
    const members = this.runtime
      .listAgents()
      .filter((a) => a.role === "member" && a.id !== authorId && !exclude.has(a.id));
    if (members.length === 0) {
      return null;
    }
    if (preferredReviewer && preferredReviewer !== authorId) {
      const explicit = members.find((m) => m.id === preferredReviewer);
      if (explicit) return explicit;
    }
    const author = this.runtime.getAgent(authorId);
    // Cheapest first (H1, 2026-12-11: the local pi caught every planted bug at almost no cost).
    // A member already holding a queued run counts as overloaded and only serves as a fallback.
    const costRank = (agent: AgentDescriptor): number => {
      const ranked = this.config.reviewerCostRank;
      if (ranked.length > 0) {
        const rank = ranked.indexOf(agent.id);
        return rank < 0 ? ranked.length : rank;
      }
      const rank = DEFAULT_REVIEWER_ADAPTER_COST.indexOf(agent.adapter);
      return rank < 0 ? DEFAULT_REVIEWER_ADAPTER_COST.length : rank;
    };
    const busy = (a: AgentDescriptor): number => (a.status === "running" ? 1 : 0) + (a.queueLength ?? 0);
    const sortByAvailability = (list: AgentDescriptor[]): AgentDescriptor[] =>
      [...list].sort((a, b) => {
        const overA = busy(a) > 1 ? 1 : 0;
        const overB = busy(b) > 1 ? 1 : 0;
        return overA - overB || costRank(a) - costRank(b) || busy(a) - busy(b);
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
      // A merge blocked by the main checkout must not auto-approve either; route it to review.
      conflict: Boolean(merge.conflict || merge.blocked),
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

    if ((Array.isArray(item.payload.failedReviewers) && item.payload.failedReviewers.length > 0) || item.payload.spotCheck) {
      this.board.amendItem({
        itemId,
        actor: "tianqing-secretary",
        payloadPatch: { failedReviewers: [], spotCheck: null },
        reason: "peer-review:new-submission",
      });
    }
    if (this.startSelfCheck(item, authorId, submitSummary)) {
      return {};
    }
    return this.continueToReview(item, authorId, submitSummary, policy.reviewer);
  }

  /**
   * One fresh session of the author re-reads the card and checks its own submission before review
   * (H5, 2026-12-11). Runs once per card, only for the configured adapters; review continues after it.
   */
  private startSelfCheck(item: BoardItem, authorId: string, submitSummary: string): boolean {
    const author = this.runtime.getAgent(authorId);
    if (!author || !this.config.selfCheckAdapters.includes(author.adapter)) return false;
    if (item.payload.selfCheck) return false;
    const prompt = [
      `You submitted task [${item.id}] "${item.title}". Before a teammate reviews it, check it once more with fresh eyes.`,
      `Card: ${item.summary ?? ""}`,
      `Your submission summary: ${submitSummary}`,
      "",
      "Re-read the card and check every requirement against the code in this working directory, especially edge cases and invalid input.",
      "Write throwaway tests or scripts to verify instead of trusting the existing checks; delete them afterwards.",
      "If something is wrong, fix it here. If everything is right, change nothing.",
      "Keep all existing features, exports and tests; do not touch files unrelated to this card.",
      "Do not run keel submit or keel review. End with one or two sentences: what you found and what you changed.",
    ].join("\n");
    const queued = this.runtime.enqueueRun(authorId, prompt, {
      sliceId: item.id,
      purpose: "task",
      freshSession: true,
      requireSubmission: false,
      skipReview: true,
    });
    this.board.amendItem({
      itemId: item.id,
      actor: "tianqing-secretary",
      payloadPatch: { selfCheck: { by: authorId, runId: queued.runId } },
      reason: "self-check:requested",
    });
    this.board.appendEvent("tianqing-secretary", "review.self_check", { itemId: item.id, authorId, runId: queued.runId }, item.id);
    void queued.done
      .catch(() => null)
      .then(() => {
        if (this.disposed) return;
        const fresh = this.board.getItem(item.id);
        if (!fresh || fresh.status !== "active" || fresh.ownerState !== "reviewing") return;
        this.continueToReview(fresh, authorId, submitSummary, this.resolveItemAutonomy(fresh).reviewer);
      });
    return true;
  }

  private continueToReview(
    item: BoardItem,
    authorId: string,
    submitSummary: string,
    preferredReviewer?: string,
  ): { peerReviewRunId?: string } {
    const itemId = item.id;
    const acceptanceCommand =
      typeof item.payload.acceptanceCommand === "string" ? item.payload.acceptanceCommand.trim() : "";
    if (this.config.preReviewCheck && acceptanceCommand) {
      // Free machine check first; only a passing submission costs a model review.
      void this.checkThenReview(item, authorId, submitSummary, acceptanceCommand, preferredReviewer).catch((err) => {
        this.board.flagHighlight(
          itemId,
          "tianqing-secretary",
          `自动验收出错，改为直接互审：${err instanceof Error ? err.message : String(err)}`,
        );
        const fresh = this.board.getItem(itemId);
        if (fresh && fresh.ownerState === "reviewing") {
          this.requestPeerReview(fresh, authorId, submitSummary, preferredReviewer);
        }
      });
      return {};
    }
    return this.requestPeerReview(item, authorId, submitSummary, preferredReviewer);
  }

  private async checkThenReview(
    item: BoardItem,
    authorId: string,
    submitSummary: string,
    command: string,
    preferredReviewer?: string,
  ): Promise<void> {
    const scratch = await this.worktree.createScratchWorktree(this.runtime.getWorkspaceDir(), `check-${item.id}`, item);
    if (!scratch) {
      this.requestPeerReview(item, authorId, submitSummary, preferredReviewer);
      return;
    }
    let result: { passed: boolean; exitCode: number | null; output: string };
    try {
      result = await runAcceptanceCommand(command, scratch.path, ACCEPTANCE_TIMEOUT_MS);
    } finally {
      await this.worktree.removeScratchWorktree(scratch);
    }
    const tail = result.output.slice(-1500);
    this.board.appendEvent(
      "tianqing-secretary",
      "review.check",
      { itemId: item.id, command, passed: result.passed, exitCode: result.exitCode, outputTail: tail.slice(-500) },
      item.id,
    );
    const fresh = this.board.getItem(item.id);
    if (!fresh || fresh.status !== "active" || fresh.ownerState !== "reviewing" || this.disposed) return;
    if (result.passed) {
      this.requestPeerReview(fresh, authorId, submitSummary, preferredReviewer, new Set(), command);
      return;
    }
    this.submitPeerReview(
      item.id,
      "tianqing-secretary",
      "changes",
      `自动验收没通过（${command}，退出码 ${result.exitCode ?? "超时"}）。请修好后重新提交。输出末尾：\n${tail}`,
    );
  }

  private requestPeerReview(
    item: BoardItem,
    authorId: string,
    submitSummary: string,
    preferredReviewer?: string,
    exclude: ReadonlySet<string> = new Set(),
    passedCheck?: string,
  ): { peerReviewRunId?: string } {
    const itemId = item.id;
    const reviewer = this.pickPeerReviewer(authorId, preferredReviewer, exclude);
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
      ...(passedCheck ? [`The card's acceptance check already passed automatically: ${passedCheck}`] : []),
      "Your working directory is a read-only snapshot of this submission.",
      "By default focus on the diff: does it do what the card asks, and does it delete or break anything that already existed on the main branch, or touch files outside the card's scope?",
      "You may read other files when you need context to judge, but never modify code here.",
      "Then record your review decision using ONE of:",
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

  /** A review run ended (failed, or finished without a verdict): hand the review to another member. */
  private handleReviewRunFinished(itemId: string, runId: string, reviewerId: string, reason: string): void {
    const requested = this.db
      .prepare(
        `SELECT seq, payload FROM ledger_events
         WHERE kind = 'review.requested' AND ref_id = ? AND json_extract(payload, '$.runId') = ?
         ORDER BY seq DESC LIMIT 1`,
      )
      .get(itemId, runId) as { seq: number; payload: string } | undefined;
    if (!requested) return;
    const later = this.db
      .prepare(
        `SELECT 1 FROM ledger_events
         WHERE ref_id = ? AND seq > ?
           AND ((kind = 'review.verdict' AND actor = ?) OR kind = 'review.requested')
         LIMIT 1`,
      )
      .get(itemId, requested.seq, reviewerId);
    if (later) return;
    const item = this.board.getItem(itemId);
    if (!item || item.status !== "active" || item.ownerState !== "reviewing") return;

    const requestPayload = JSON.parse(requested.payload) as { authorId?: unknown };
    const lastSubmission = item.payload.lastSubmission as { by?: unknown; summary?: unknown } | undefined;
    const authorId =
      typeof requestPayload.authorId === "string"
        ? requestPayload.authorId
        : typeof lastSubmission?.by === "string"
          ? lastSubmission.by
          : (item.owner ?? "");
    const previous = Array.isArray(item.payload.failedReviewers) ? item.payload.failedReviewers.map(String) : [];
    const failedReviewers = [...previous, reviewerId];
    this.board.amendItem({
      itemId,
      actor: "tianqing-secretary",
      payloadPatch: { failedReviewers },
      reason: "peer-review:run-failed",
    });
    this.board.appendEvent(
      "tianqing-secretary",
      "review.run_failed",
      { itemId, reviewerId, runId, reason, attempt: failedReviewers.length },
      itemId,
    );

    const fresh = this.board.getItem(itemId)!;
    if (failedReviewers.length >= MAX_REVIEW_RUN_FAILURES) {
      this.stallReview(fresh, `复核已连续 ${failedReviewers.length} 次没有完成（最近一次：${reason}）。`);
      return;
    }
    if (this.budget.isExhausted()) {
      this.board.flagHighlight(itemId, "tianqing-secretary", `预算已耗尽，无法换人复核，请人工复核「${item.title}」。`);
      return;
    }
    const summary = typeof lastSubmission?.summary === "string" ? lastSubmission.summary : "";
    const retried = this.requestPeerReview(fresh, authorId, summary, undefined, new Set(failedReviewers));
    if (!retried.peerReviewRunId) {
      this.stallReview(fresh, `找不到其他成员接手复核（${reason}）。`);
    }
  }

  /** Randomly send a peer approval to a second reviewer, at most once per submission. */
  private shouldSpotCheck(item: BoardItem, reviewerId: string): boolean {
    if (reviewerId === "human-owner" || reviewerId === "tianqing-secretary") return false;
    if (this.resolveItemAutonomy(item).review !== "peer") return false;
    if (item.payload.spotCheck) return false;
    if (this.budget.isExhausted()) return false;
    return this.random() < this.config.reviewSpotCheckRate;
  }

  private submissionAuthor(item: BoardItem): string {
    const by = (item.payload.lastSubmission as { by?: unknown } | undefined)?.by;
    return typeof by === "string" ? by : (item.owner ?? "");
  }

  private stallReview(item: BoardItem, reason: string): void {
    if (this.config.conflictEscalation.includes("human")) {
      this.escalateReviewToHuman(item, "tianqing-secretary", reason, Number(item.payload.rejectionCount ?? 0));
      return;
    }
    this.board.amendItem({
      itemId: item.id,
      actor: "tianqing-secretary",
      payloadPatch: { reviewStalled: true },
      reason: "peer-review:stalled",
    });
    this.board.appendEvent("tianqing-secretary", "review.stalled", { itemId: item.id, reason }, item.id);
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
    mergeBlocked?: boolean;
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

    this.board.appendEvent(reviewerId, "review.verdict", { itemId, reviewerId, verdict }, itemId);

    if (verdict === "escalate") {
      const rejectionCount = Number(existing.payload.rejectionCount ?? 0);
      const escalateComment = comment || "复核成员判断存在分歧，请人类拍板。";
      this.recordEscalatedReview(existing, reviewerId, "escalate", escalateComment, rejectionCount);
      return this.escalateReviewToHuman(this.board.getItem(itemId)!, reviewerId, escalateComment, rejectionCount);
    }

    if (verdict === "approve" && this.shouldSpotCheck(existing, reviewerId)) {
      const author = this.submissionAuthor(existing);
      const summary = String((existing.payload.lastSubmission as { summary?: unknown } | undefined)?.summary ?? "");
      const second = this.requestPeerReview(existing, author, summary, undefined, new Set([reviewerId]));
      if (second.peerReviewRunId) {
        this.board.amendItem({
          itemId,
          actor: "tianqing-secretary",
          payloadPatch: { spotCheck: { by: reviewerId, comment, runId: second.peerReviewRunId } },
          reason: "peer-review:spot-check",
        });
        this.board.appendEvent(
          "tianqing-secretary",
          "review.spot_check",
          { itemId, firstReviewerId: reviewerId, runId: second.peerReviewRunId },
          itemId,
        );
        return { item: this.board.getItem(itemId)! };
      }
    }

    if (verdict === "approve") {
      const merge = this.worktree.mergeWorktree(existing, this.runtime.getWorkspaceDir());
      if (merge.conflict) {
        return { item: this.board.getItem(itemId)!, mergeConflict: true };
      }
      if (merge.blocked) {
        return { item: this.board.getItem(itemId)!, mergeBlocked: true };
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
    mergeBlocked?: boolean;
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
      if (merge.blocked) {
        return { refItem: this.board.getItem(refItemId), mergeBlocked: true };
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
    const now = Date.now();
    const cooldownMs = Math.max(0, this.config.swarmCooldownMs);
    const reofferMs = Math.max(cooldownMs, this.config.swarmReofferMs);

    const bidMode = this.config.claimMode === "bid";
    const idleMembers = this.runtime
      .listAgents()
      .filter((a) => a.role === "member" && a.status === "idle" && (a.queueLength ?? 0) === 0)
      .filter((a) => !bidMode || this.remainingCapacity(a.id) > 0);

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
        // Only cards this member has not been offered yet justify a quick re-wake; a list that merely
        // shrank (cards taken by others) waits for the slow re-offer (EXP-2: 56 bid wake-ups a round).
        const hasNewCards = itemIds.some((id) => !prev.itemIds.has(id));
        const requiredWait = hasNewCards ? cooldownMs : reofferMs;
        if (elapsed < requiredWait) {
          recordNextWait(requiredWait - elapsed);
          continue;
        }
      }

      const cardLines = claimable
        .map((c) => `- [${c.id}] ${c.title}: ${c.summary}`)
        .join("\n");
      const windowSeconds = Math.round(this.config.bidWindowMs / 1000);
      const prompt = bidMode
        ? [
            "Cards open for bidding:",
            cardLines,
            "",
            'Bid for the card(s) you are best suited to (at most 2): keel bid <itemId> "<why you fit, how you would do it, how confident you are>"',
            "Decide from this list only: do not explore the repository and do not edit files.",
            `Bidding stays open for about ${windowSeconds} seconds; then the secretary allocates cards using everyone's bids and track record, so speed does not matter.`,
            "After bidding, stop. You may also bid for nothing this round.",
          ].join("\n")
        : [
            "The shared blackboard currently has self-claimable tasks available:",
            cardLines,
            "",
            "Take your time: you may read the repository and the cards' acceptance checks before deciding.",
            'When you have decided, run: keel claim <itemId> "<short reason>". Claims are first come, first served.',
            "If the claim succeeds, stop right away; the work itself starts in a separate run in your own working copy.",
            "If the claim is rejected because the card is already owned, choose another card from the list or stop.",
            "Claim at most one card. Do not edit any files during this offer. You may also choose not to claim any task right now.",
          ].join("\n");

      try {
        const queued = this.runtime.enqueueRun(member.id, prompt, {
          purpose: bidMode ? "swarm_bid" : "swarm_offer",
          timeoutMs: bidMode
            ? Math.min(this.config.swarmOfferTimeoutMs, this.config.bidWindowMs)
            : this.config.swarmOfferTimeoutMs,
          useWorktree: false,
          requireSubmission: false,
        });
        this.lastOfferByAgent.set(member.id, { at: now, itemIds: new Set(itemIds) });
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
    if (bidMode && offeredCount > 0 && !this.bidTimer) {
      // Small grace so bids sent at the very end of the window still count.
      this.bidTimer = setTimeout(() => {
        this.bidTimer = null;
        void this.allocateBids();
      }, Math.max(50, this.config.bidWindowMs) + Math.min(2_000, this.config.bidWindowMs / 10));
      this.bidTimer.unref?.();
    }

    return offeredCount;
  }

  // ----- Bid mode: members bid with reasons, the secretary allocates -----

  private openCardCount(agentId: string): number {
    return this.board.listItems({ zone: "tasks", status: "active" }).filter((item) => item.owner === agentId).length;
  }

  private remainingCapacity(agentId: string): number {
    const max = this.config.maxOpenCardsPerMember;
    return max > 0 ? Math.max(0, max - this.openCardCount(agentId)) : Number.POSITIVE_INFINITY;
  }

  recordBid(itemId: string, agentId: string, reason: string): { itemId: string; agentId: string; bidders: number } {
    if (this.config.claimMode !== "bid") {
      throw new KernelError("Bidding is not enabled; use keel claim.", 409, "NOT_BID_MODE");
    }
    if (!reason) {
      throw new KernelError("A bid needs a reason: why you fit, how you would do it, how confident you are.", 400, "BID_REASON_REQUIRED");
    }
    if (!this.listSelfClaimableItems().some((item) => item.id === itemId)) {
      throw new KernelError(`Card ${itemId} is not open for bidding (already allocated or not ready).`, 409, "ITEM_NOT_OPEN");
    }
    const list = (this.bids.get(itemId) ?? []).filter((bid) => bid.agentId !== agentId);
    list.push({ agentId, reason: reason.slice(0, 600), at: Date.now() });
    this.bids.set(itemId, list);
    this.board.appendEvent(agentId, "swarm.bid", { itemId, agentId, reason: reason.slice(0, 600) }, itemId);
    return { itemId, agentId, bidders: list.length };
  }

  /** Close the bidding window: let the secretary allocate, falling back to a simple rule. */
  async allocateBids(): Promise<number> {
    if (this.allocating || this.disposed || !this.config.enabled) return 0;
    this.allocating = true;
    let assigned = 0;
    try {
      const open = this.listSelfClaimableItems();
      if (open.length === 0) {
        this.bids.clear();
        return 0;
      }
      const members = this.runtime.listAgents().filter((a) => a.role === "member");
      const capacity = new Map(members.map((m) => [m.id, this.remainingCapacity(m.id)]));
      const bids = open.flatMap((item) => (this.bids.get(item.id) ?? []).map((bid) => ({ itemId: item.id, ...bid })));

      let plan: AllocationEntry[] = [];
      let source: "llm" | "rule" = "rule";
      let fallbackReason: string | undefined;
      const brainId = this.config.secretaryBrainAgentId;
      const brain = brainId ? this.runtime.getAgent(brainId) : null;
      if (brain) {
        try {
          plan = await this.allocateWithSecretary(brain, open, bids, members, capacity);
          source = "llm";
        } catch (err) {
          fallbackReason = err instanceof Error ? err.message : String(err);
        }
      } else {
        fallbackReason = "未配置小秘书大脑";
      }
      if (source === "rule") {
        plan = this.allocateByRule(open, bids, members, capacity);
      }

      const taken = new Set<string>();
      for (const entry of plan) {
        const item = this.board.getItem(entry.itemId);
        const left = capacity.get(entry.agentId) ?? 0;
        if (!item || item.owner || item.status !== "active" || taken.has(entry.itemId) || left <= 0) continue;
        if (this.budget.isExhausted()) break;
        try {
          this.claimItemForAgent(entry.itemId, entry.agentId, `小秘书分配：${entry.reason}`, { self: false });
        } catch {
          continue;
        }
        taken.add(entry.itemId);
        capacity.set(entry.agentId, left - 1);
        assigned += 1;
        this.board.appendEvent(
          "tianqing-secretary",
          "secretary.allocated",
          {
            itemId: entry.itemId,
            agentId: entry.agentId,
            reason: entry.reason,
            source,
            bidders: bids.filter((bid) => bid.itemId === entry.itemId).map((bid) => bid.agentId),
            ...(fallbackReason ? { fallbackReason } : {}),
          },
          entry.itemId,
        );
      }
      for (const item of open) this.bids.delete(item.id);
      return assigned;
    } finally {
      this.allocating = false;
      if (!this.disposed && this.config.enabled) this.scheduleSwarmCheck();
    }
  }

  private allocateByRule(
    open: BoardItem[],
    bids: Array<{ itemId: string; agentId: string; reason: string; at: number }>,
    members: AgentDescriptor[],
    capacity: Map<string, number>,
  ): AllocationEntry[] {
    const left = new Map(capacity);
    const plan: AllocationEntry[] = [];
    const take = (itemId: string, agentId: string, reason: string): void => {
      plan.push({ itemId, agentId, reason });
      left.set(agentId, (left.get(agentId) ?? 0) - 1);
    };
    for (const item of open) {
      const bidders = bids
        .filter((bid) => bid.itemId === item.id && (left.get(bid.agentId) ?? 0) > 0)
        .sort((a, b) => (left.get(b.agentId) ?? 0) - (left.get(a.agentId) ?? 0) || a.at - b.at);
      if (bidders[0]) {
        take(item.id, bidders[0].agentId, "规则兜底：报名者中手上活最少的");
        continue;
      }
      const idle = members
        .filter((m) => m.status === "idle" && (m.queueLength ?? 0) === 0 && (left.get(m.id) ?? 0) > 0)
        .filter((m) => !plan.some((p) => p.agentId === m.id))
        .sort((a, b) => (left.get(b.id) ?? 0) - (left.get(a.id) ?? 0));
      if (idle[0]) take(item.id, idle[0].id, "规则兜底：无人报名，派给空闲成员");
    }
    return plan;
  }

  private async allocateWithSecretary(
    brain: AgentDescriptor,
    open: BoardItem[],
    bids: Array<{ itemId: string; agentId: string; reason: string }>,
    members: AgentDescriptor[],
    capacity: Map<string, number>,
  ): Promise<AllocationEntry[]> {
    const memberBriefs = members.map((m) => {
      const cap = capacity.get(m.id) ?? 0;
      return {
        agentId: m.id,
        idle: m.status === "idle" && (m.queueLength ?? 0) === 0,
        openCards: this.openCardCount(m.id),
        remainingCapacity: Number.isFinite(cap) ? cap : "unlimited",
        thisRound: this.collectMemberStats(m.id),
      };
    });
    const prompt = [
      "You are the Keel secretary. Allocate the open cards below to members.",
      "Rules: each card goes to at most one member; never exceed a member's remaining capacity;",
      "prefer bidders whose reasons and track record fit the card; when fit is similar, spread work fairly instead of favouring whoever is fastest;",
      "a card nobody bid for may go to an idle member with capacity, or stay open for the next round.",
      "Give each choice one short Chinese sentence as the reason.",
      'Return STRICT JSON ONLY: {"assignments":[{"itemId":"<id>","agentId":"<id>","reason":"<why>"}]}',
      "",
      `Open cards: ${JSON.stringify(open.map((item) => ({ itemId: item.id, title: item.title, summary: item.summary.slice(0, 300) })))}`,
      `Bids: ${JSON.stringify(bids.map(({ itemId, agentId, reason }) => ({ itemId, agentId, reason })))}`,
      `Members: ${JSON.stringify(memberBriefs)}`,
      `Track record from past rounds:\n${this.config.memberProfileBrief || "(none yet)"}`,
    ].join("\n");
    const output = await this.runtime.invokeDirectForSecretary(brain, prompt, this.config.secretaryBrainTimeoutMs);
    const parsed = extractJsonFromText(output) as { assignments?: unknown };
    if (!Array.isArray(parsed?.assignments)) {
      throw new Error("Missing assignments array in secretary JSON");
    }
    const openIds = new Set(open.map((item) => item.id));
    const memberIds = new Set(members.map((m) => m.id));
    return parsed.assignments.flatMap((raw) => {
      if (!raw || typeof raw !== "object") return [];
      const entry = raw as Record<string, unknown>;
      const itemId = typeof entry.itemId === "string" ? entry.itemId.trim() : "";
      const agentId = typeof entry.agentId === "string" ? entry.agentId.trim() : "";
      if (!openIds.has(itemId) || !memberIds.has(agentId)) return [];
      const reason = typeof entry.reason === "string" && entry.reason.trim() ? entry.reason.trim().slice(0, 200) : "小秘书分配";
      return [{ itemId, agentId, reason }];
    });
  }
}

interface AllocationEntry {
  itemId: string;
  agentId: string;
  reason: string;
}
