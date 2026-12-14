import type { BoardItem, DivergencePayload, PendingEscalation } from "@keel/shared";
import type { AutonomyContext } from "./context.ts";

export class ConflictService {
  private readonly context: AutonomyContext;

  constructor(context: AutonomyContext) {
    this.context = context;
  }

  findLatestOwnerForConflict(item: BoardItem): string | null {
    if (item.owner && this.context.runtime.getAgent(item.owner)?.role === "member") {
      return item.owner;
    }
    const lastSub = item.payload.lastSubmission as { by?: unknown } | undefined;
    if (typeof lastSub?.by === "string" && this.context.runtime.getAgent(lastSub.by)?.role === "member") {
      return lastSub.by;
    }
    const claimed = this.context.board.latestItemEvent(item.id, "owner.claimed");
    const ownerFromLedger = typeof claimed?.payload.owner === "string" ? claimed.payload.owner : claimed?.actor;
    if (ownerFromLedger && this.context.runtime.getAgent(ownerFromLedger)?.role === "member") {
      return ownerFromLedger;
    }
    return null;
  }

  handleMergeConflictOpened(divergence: BoardItem<DivergencePayload>): void {
    const refItemId = typeof divergence.payload.refItemId === "string" ? divergence.payload.refItemId : null;
    if (!refItemId) return;
    const item = this.context.board.getItem(refItemId);
    if (!item || item.status !== "active") return;

    const ownerId = this.findLatestOwnerForConflict(item);
    const prevAttempts = Number(item.payload.conflictAttempts ?? 0);
    const maxAttempts = Math.max(1, this.context.config.maxRejectionsBeforeEscalate);

    if (!ownerId) {
      this.escalateMergeConflict(item, divergence, "找不到任务的最近负责人，无法自动安排处理合并冲突。");
      return;
    }
    if (prevAttempts >= maxAttempts) {
      this.escalateMergeConflict(
        item,
        divergence,
        `成员已尝试解决冲突 ${prevAttempts} 次，仍无法合并。已达到重试上限。`,
      );
      return;
    }
    if (this.context.budget.isExhausted()) {
      this.escalateMergeConflict(item, divergence, "预算已耗尽，无法自动唤醒成员解决合并冲突。");
      return;
    }

    const targetBranch =
      typeof divergence.payload.targetBranch === "string" && divergence.payload.targetBranch.trim().length > 0
        ? divergence.payload.targetBranch.trim()
        : this.context.worktree.getConfig().targetBranch?.trim() || "main";
    const conflictFiles = Array.isArray(divergence.payload.conflictFiles)
      ? divergence.payload.conflictFiles.map(String)
      : [];
    const fileList = conflictFiles.length > 0 ? conflictFiles.join(", ") : "(see git status)";
    const escalationHint = this.context.config.conflictEscalation.includes("human")
      ? '若确实存在无法自行裁决的冲突，可使用 keel block "<原因>" 阻塞并升级给用户决策。'
      : "未启用人工处理，请在工作副本中解决冲突并重新提交。";

    const prompt = [
      `任务 [${item.id}]「${item.title}」合并到主分支 ${targetBranch} 时发生合并冲突（涉及文件：${fileList}）。`,
      `请在当前保留的工作副本中拉取/合并最新本地 ${targetBranch} 分支（如执行 git merge --no-edit ${targetBranch}），保留主线已有改动与本卡改动，解决冲突并完成 Git 合并提交。`,
      `运行本卡验收通过后，请用 keel submit "<简明总结>" 重新提交，随后照常进入审核流程。`,
      escalationHint,
    ].join("\n");

    const { board } = this.context;
    // Take the card back and count the attempt together, before queueing, so a repeated
    // conflict event finds this one already in progress.
    const started = board.atomically(() => {
      const fresh = board.getItem(item.id);
      if (!fresh || fresh.status !== "active" || fresh.payload.activeConflictDivergenceId === divergence.id) return null;
      const attempts = Number(fresh.payload.conflictAttempts ?? 0) + 1;
      if (attempts > maxAttempts) return "limit" as const;
      const pending = fresh.payload.pendingEscalation as PendingEscalation | null | undefined;
      // A card waiting for a higher tier member keeps waiting; its owner only fixes the merge meanwhile.
      if (!(fresh.ownerState === "waiting" && pending && pending.from === fresh.owner)) {
        board.claimOwner(item.id, ownerId, "editing", { reason: "merge-conflict-auto-resolve" });
      }
      return board.amendItem({
        itemId: item.id,
        actor: "tianqing-secretary",
        payloadPatch: { activeConflictDivergenceId: divergence.id, activeConflictRunId: null, conflictAttempts: attempts },
        reason: "conflict:auto_wake_owner",
      });
    });
    if (!started) return;
    if (started === "limit") {
      this.escalateMergeConflict(item, divergence, `成员已尝试解决冲突 ${maxAttempts} 次，仍无法合并。已达到重试上限。`);
      return;
    }
    const nextAttempts = Number(started.payload.conflictAttempts);
    let queuedRunId: string;
    try {
      const queued = this.context.runtime.enqueueRun(ownerId, prompt, {
        sliceId: item.id,
        purpose: "task",
        useWorktree: true,
        skipReview: this.context.resolveItemAutonomy(item).review === "none",
        requireSubmission: true,
      });
      queuedRunId = queued.runId;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.escalateMergeConflict(started, divergence, `自动唤醒成员 ${ownerId} 失败：${msg}`);
      return;
    }

    board.amendItem({
      itemId: item.id,
      actor: "tianqing-secretary",
      payloadPatch: { activeConflictRunId: queuedRunId },
      reason: "conflict:auto_wake_owner",
    });
    this.context.board.amendItem({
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

  resolveMergeConflictsOnMerged(itemId: string): void {
    const item = this.context.board.getItem(itemId);
    const activeConflicts = this.context.board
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
        note: `成员 ${resolvedBy} 已解决冲突，任务改动已合并到目标分支。`,
        decidedAt,
        resolutionPath: "member_self" as const,
      };
      this.context.board.amendItem({
        itemId: div.id,
        actor: resolvedBy,
        status: "resolved",
        payloadPatch: { resolution },
        reason: "conflict:resolved_by_member",
      });
      this.context.board.handleBriefings(div.id, resolvedBy, "合并冲突已解决");
      this.context.board.appendEvent(
        resolvedBy,
        "divergence.resolved",
        { ...resolution, divergenceId: div.id, refItemId: itemId },
        div.id,
      );
    }

    if (item) {
      this.context.board.amendItem({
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

  escalateMergeConflict(
    item: BoardItem,
    divergence: BoardItem<DivergencePayload>,
    reason: string,
  ): void {
    const canEscalateToHuman = this.context.config.conflictEscalation.includes("human");
    if (canEscalateToHuman) {
      this.context.board.amendItem({
        itemId: item.id,
        actor: "tianqing-secretary",
        payloadPatch: { activeConflictRunId: null },
        reason: "conflict:escalated_to_human",
      });
      this.context.board.amendItem({
        itemId: divergence.id,
        actor: "tianqing-secretary",
        payloadPatch: {
          escalationPath: "human",
          escalationReason: reason,
        },
        reason: "conflict:escalated_to_human",
      });
      this.context.board.flagHighlight(
        item.id,
        "tianqing-secretary",
        `合并冲突需要人工处理：${reason}`,
      );
      return;
    }

    // No active fallback configured (e.g. conflictEscalation: [] or only reserved options):
    // do not escalate to human; mark card as blocked/stalled with no escalation path.
    this.context.board.amendItem({
      itemId: item.id,
      actor: "tianqing-secretary",
      payloadPatch: {
        activeConflictRunId: null,
        conflictExhausted: true,
        conflictEscalationPath: "none",
      },
      reason: "conflict:no_escalation",
    });
    this.context.board.amendItem({
      itemId: divergence.id,
      actor: "tianqing-secretary",
      payloadPatch: {
        escalationPath: "none",
        escalationReason: reason,
        configuredEscalation: [...this.context.config.conflictEscalation],
      },
      reason: "conflict:no_escalation",
    });
    this.context.board.handleBriefings(divergence.id, "tianqing-secretary", "冲突处理已停止");
  }
}
