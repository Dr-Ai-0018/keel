import type { AgentDescriptor, BoardItem } from "@keel/shared";
import { KernelError } from "../../infrastructure/errors.ts";
import { extractJsonFromText } from "./model-response.ts";
import type { RecommendationService } from "./recommendations.ts";
import type { AutonomyContext } from "./context.ts";
import { availableMembers, resumeEscalations, resumeUnavailableTasks } from "./cascade.ts";

interface AllocationEntry {
  itemId: string;
  agentId: string;
  reason: string;
}

export class ClaimService {
  private readonly context: AutonomyContext;
  private readonly recommendations: RecommendationService;
  private readonly lastOfferByAgent = new Map<string, { at: number; itemIds: ReadonlySet<string> }>();
  private swarmTimer: ReturnType<typeof setTimeout> | null = null;
  private swarmRecheckTimer: ReturnType<typeof setTimeout> | null = null;
  private bidTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly bids = new Map<string, Array<{ agentId: string; reason: string; at: number }>>();
  private allocating = false;

  constructor(context: AutonomyContext, recommendations: RecommendationService) {
    this.context = context;
    this.recommendations = recommendations;
  }

  stopRechecks(): void {
    if (this.swarmRecheckTimer) clearTimeout(this.swarmRecheckTimer);
    this.swarmRecheckTimer = null;
  }

  dispose(): void {
    for (const timer of [this.swarmTimer, this.swarmRecheckTimer, this.bidTimer]) {
      if (timer) clearTimeout(timer);
    }
    this.swarmTimer = null;
    this.swarmRecheckTimer = null;
    this.bidTimer = null;
  }

  listSelfClaimableItems(): BoardItem[] {
    const tasks = this.context.board.listItems({ zone: "tasks", status: "active" });
    return tasks.filter((item) => {
      if (item.owner) return false;
      if (!this.context.board.isLeafTaskClaimable(item)) return false;
      return this.context.resolveItemAutonomy(item).selfClaim;
    });
  }

  claimItemForAgent(
    itemId: string,
    agentId: string,
    reason?: string,
    options: { autoStart?: boolean; self?: boolean } = {},
  ): { item: BoardItem; runId?: string; queued?: boolean } {
    const existing = this.context.board.getItem(itemId);
    if (!existing) {
      throw new KernelError(`Board item not found: ${itemId}`, 400, "ITEM_NOT_FOUND");
    }
    if (existing.owner === agentId) return { item: existing };
    if (existing.owner && existing.owner !== agentId) {
      this.context.board.appendEvent(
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
      this.context.budget.assertWithinBudget();
    }

    const claimed = this.context.board.claimOwner(itemId, agentId, "editing", {
      self: options.self ?? true,
      reason,
    });

    if (options.autoStart !== false) {
      const policy = this.context.resolveItemAutonomy(claimed);
      const effectivePrompt = `You claimed task [${claimed.id}] "${claimed.title}". ${claimed.summary} When finished, submit your summary via \`keel submit "<summary>"\`.`;
      try {
        const queued = this.context.runtime.enqueueRun(agentId, effectivePrompt, {
          sliceId: claimed.id,
          purpose: "task",
          skipReview: policy.review === "none",
          requireSubmission: true,
        });
        return { item: claimed, runId: queued.runId, queued: queued.queued };
      } catch (err) {
        if (!existing.owner) {
          this.context.board.releaseOwner(claimed.id, "tianqing-secretary", "idle");
        }
        throw err;
      }
    }

    return { item: claimed };
  }

  scheduleSwarmCheck(): void {
    if (!this.context.config.enabled || this.context.disposed || this.swarmTimer) {
      return;
    }
    this.swarmTimer = setTimeout(() => {
      this.swarmTimer = null;
      this.triggerSwarmOffers();
    }, 50);
    this.swarmTimer.unref?.();
  }

  private scheduleNextSwarmRecheck(delayMs: number): void {
    if (!this.context.config.enabled || this.context.disposed || this.context.budget.isExhausted()) {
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
    if (!this.context.config.enabled || this.context.disposed) return 0;
    this.context.resumeBudgetRevisions();
    const escalation = this.context.config.claimMode === "cascade" ? resumeEscalations(this.context) : undefined;
    const replacement = resumeUnavailableTasks(this.context);
    const nextTransfer = escalation === undefined ? replacement : Math.min(escalation, replacement ?? Infinity);
    if (nextTransfer !== undefined) this.scheduleNextSwarmRecheck(nextTransfer);
    if (this.context.budget.isExhausted()) return 0;
    const claimable = this.listSelfClaimableItems();
    if (claimable.length === 0) {
      if (nextTransfer === undefined) this.stopRechecks();
      return 0;
    }
    if (this.context.config.claimMode === "cascade") {
      const members = availableMembers(this.context, this.context.runtime.taskMembers());
      let assigned = 0;
      for (const item of claimable) {
        const member = members.shift();
        if (!member || this.context.budget.isExhausted()) break;
        try {
          this.claimItemForAgent(item.id, member.id, "按价格档位和当前负荷分配", { self: false });
          assigned++;
        } catch (error) {
          this.context.board.flagHighlight(item.id, "tianqing-secretary", `自动分配失败：${String(error)}`);
        }
      }
      return assigned;
    }
    const itemIds = claimable.map((c) => c.id);
    const now = Date.now();
    const cooldownMs = Math.max(0, this.context.config.swarmCooldownMs);
    const reofferMs = Math.max(cooldownMs, this.context.config.swarmReofferMs);

    const bidMode = this.context.config.claimMode === "bid";
    const idleMembers = this.context.runtime
      .taskMembers()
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
      if (this.context.budget.isExhausted()) {
        break;
      }
      const prev = this.lastOfferByAgent.get(member.id);
      if (prev) {
        const elapsed = now - prev.at;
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
      const windowSeconds = Math.round(this.context.config.bidWindowMs / 1000);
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
        const queued = this.context.runtime.enqueueRun(member.id, prompt, {
          purpose: bidMode ? "swarm_bid" : "swarm_offer",
          timeoutMs: bidMode
            ? Math.min(this.context.config.swarmOfferTimeoutMs, this.context.config.bidWindowMs)
            : this.context.config.swarmOfferTimeoutMs,
          useWorktree: false,
          requireSubmission: false,
        });
        this.lastOfferByAgent.set(member.id, { at: now, itemIds: new Set(itemIds) });
        recordNextWait(reofferMs);
        this.context.board.appendEvent(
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
      }, Math.max(50, this.context.config.bidWindowMs) + Math.min(2_000, this.context.config.bidWindowMs / 10));
      this.bidTimer.unref?.();
    }

    return offeredCount;
  }

  private openCardCount(agentId: string): number {
    return this.context.board.listItems({ zone: "tasks", status: "active" }).filter((item) => item.owner === agentId).length;
  }

  private remainingCapacity(agentId: string): number {
    const max = this.context.config.maxOpenCardsPerMember;
    return max > 0 ? Math.max(0, max - this.openCardCount(agentId)) : Number.POSITIVE_INFINITY;
  }

  recordBid(itemId: string, agentId: string, reason: string): { itemId: string; agentId: string; bidders: number } {
    if (this.context.config.claimMode !== "bid") {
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
    this.context.board.appendEvent(agentId, "swarm.bid", { itemId, agentId, reason: reason.slice(0, 600) }, itemId);
    return { itemId, agentId, bidders: list.length };
  }

  async allocateBids(): Promise<number> {
    if (this.allocating || this.context.disposed || !this.context.config.enabled || this.context.config.claimMode !== "bid") return 0;
    this.allocating = true;
    let assigned = 0;
    try {
      const open = this.listSelfClaimableItems();
      if (open.length === 0) {
        this.bids.clear();
        return 0;
      }
      const members = this.context.runtime.taskMembers();
      const capacity = new Map(members.map((m) => [m.id, this.remainingCapacity(m.id)]));
      const bids = open.flatMap((item) => (this.bids.get(item.id) ?? []).map((bid) => ({ itemId: item.id, ...bid })));

      let plan: AllocationEntry[] = [];
      let source: "llm" | "rule" = "rule";
      let fallbackReason: string | undefined;
      const brainId = this.context.config.secretaryBrainAgentId;
      const brain = brainId ? this.context.runtime.getAgent(brainId) : null;
      if (brain) {
        try {
          plan = await this.allocateWithSecretary(brain, open, bids, members, capacity);
          source = "llm";
        } catch (err) {
          fallbackReason = err instanceof Error ? err.message : String(err);
        }
      } else {
        fallbackReason = "未配置调度助手";
      }
      if (source === "rule") {
        plan = this.allocateByRule(open, bids, members, capacity);
      }

      const taken = new Set<string>();
      if (this.context.config.claimMode !== "bid") return 0;
      for (const entry of plan) {
        const item = this.context.board.getItem(entry.itemId);
        const left = capacity.get(entry.agentId) ?? 0;
        if (!item || item.owner || item.status !== "active" || taken.has(entry.itemId) || left <= 0) continue;
        if (this.context.budget.isExhausted()) break;
        try {
          this.claimItemForAgent(entry.itemId, entry.agentId, `调度助手分配：${entry.reason}`, { self: false });
        } catch {
          continue;
        }
        taken.add(entry.itemId);
        capacity.set(entry.agentId, left - 1);
        assigned += 1;
        this.context.board.appendEvent(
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
      if (!this.context.disposed && this.context.config.enabled) this.scheduleSwarmCheck();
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
      if (idle[0]) take(item.id, idle[0].id, "规则兜底：无人报名，分配给空闲成员");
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
        runHistory: this.recommendations.collectMemberStats(m.id),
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
      "runHistory: completedRuns and avgDurationMs cover the latest 30 task runs; rejections counts all recorded change requests.",
      `Track record from past rounds:\n${this.context.config.memberProfileBrief || "(none yet)"}`,
    ].join("\n");
    const output = await this.context.runtime.invokeDirectForSecretary(brain, prompt, this.context.config.secretaryBrainTimeoutMs);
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
      const reason = typeof entry.reason === "string" && entry.reason.trim() ? entry.reason.trim().slice(0, 200) : "调度助手分配";
      return [{ itemId, agentId, reason }];
    });
  }
}
