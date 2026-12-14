import type {
  AcceptanceAttempt,
  AcceptanceLadder,
  AgentDescriptor,
  BoardItem,
  DivergencePayload,
  PeerReviewVerdict,
  RunEffort,
  SovereignDecisionInput,
} from "@keel/shared";
import { KernelError } from "../../infrastructure/errors.ts";
import { runAcceptanceCommand } from "../../infrastructure/process-runner.ts";
import type { RunTokenContext } from "../runtime.ts";
import { submissionRef } from "../blackboard.ts";
import { repeatWindowMs } from "../availability.ts";
import type { AutonomyContext } from "./context.ts";
import { findEnvironmentProblem } from "./acceptance-environment.ts";
import { escalateTask } from "./cascade.ts";

const MAX_REVIEW_RUN_FAILURES = 3;
const ACCEPTANCE_TIMEOUT_MS = 120_000;

function describeAttempts(attempts: AcceptanceAttempt[]): string {
  return attempts.map((attempt, index) =>
    `第 ${index + 1} 次：${attempt.by}（${attempt.effort ? `深度 ${attempt.effort}` : "平时的深度"}）—— ${attempt.reason}`).join("\n");
}
/** The secretary sends work back on behalf of checks; people may review any card. */
const SELF_REVIEW_ALLOWED = new Set(["tianqing-secretary", "human-owner", "human"]);
type RevisionSource = "human" | { reviewerId: string } | { divergenceId: string };
type PeerReviewOutcome = {
  item: BoardItem;
  escalated?: boolean;
  divergence?: BoardItem;
  rerunId?: string;
  mergeConflict?: boolean;
  mergeBlocked?: boolean;
};

export class ReviewService {
  private readonly context: AutonomyContext;

  constructor(context: AutonomyContext) {
    this.context = context;
  }

  pickPeerReviewer(
    authorId: string,
    preferredReviewer?: string,
    exclude: ReadonlySet<string> = new Set(),
    keyReview = false,
  ): AgentDescriptor | null {
    const pool = this.context.runtime.taskMembers();
    const members = pool.filter((agent) => agent.role === "member" && agent.id !== authorId && !exclude.has(agent.id));
    if (members.length === 0) {
      return null;
    }
    if (preferredReviewer && preferredReviewer !== authorId) {
      const explicit = members.find((m) => m.id === preferredReviewer);
      if (explicit) return explicit;
    }
    if (keyReview) {
      const configured = members.find((member) => member.id === this.context.config.keyReviewer);
      return configured ?? members.sort((left, right) => (right.costTier ?? 2) - (left.costTier ?? 2))[0]!;
    }
    const author = this.context.runtime.getAgent(authorId);

    const costRank = (agent: AgentDescriptor): number => {
      const ranked = this.context.config.reviewerCostRank;
      if (ranked.length > 0) {
        const rank = ranked.indexOf(agent.id);
        return rank < 0 ? ranked.length : rank;
      }
      return agent.costTier ?? 2;
    };
    const busy = (a: AgentDescriptor): number => (a.status === "running" ? 1 : 0) + (a.queueLength ?? 0);
    const ranked = members.sort((left, right) =>
      Number(left.adapter === author?.adapter) - Number(right.adapter === author?.adapter) ||
      costRank(left) - costRank(right) ||
      busy(left) - busy(right),
    );
    const tier = ranked[0]!.costTier;
    return ranked.filter(member => member.costTier === tier).sort((left, right) => busy(left) - busy(right))[0]!;
  }

  async submitRun(ctx: RunTokenContext, summary: string) {
    const { itemId } = ctx;
    if (!itemId || ctx.purpose !== "task") throw new KernelError("Only task runs can submit work.", 403);
    return this.context.worktree.forItem(itemId, () => this.submitRunNow(ctx, itemId, summary));
  }

  private async submitRunNow(ctx: RunTokenContext, itemId: string, summary: string) {
    const { agentId, runId } = ctx;
    const item = this.context.board.getItem(itemId);
    if (!item) throw new KernelError("Task not found.", 404);
    const workspace = this.context.runtime.getWorkspaceDir();
    const outside = await this.context.worktree.outsideAllowedPaths(item, workspace, ctx.sharedCwd);
    const skipReview = ctx.skipReview && outside?.length === 0;
    const commitSha = await this.context.worktree.snapshotSubmission(item, workspace);
    const snapshot = { ...item, payload: { ...item.payload, lastSubmission: { version: submissionRef(item).version + 1, commitSha } } };
    const merge = skipReview ? await this.context.worktree.mergeWorktree(snapshot, workspace) : null;
    const mergeFailed = merge?.ok === false;
    if (mergeFailed && !merge.conflict) {
      this.context.board.flagBlocked(itemId, "tianqing-secretary", merge.error || "无法合并，请检查主目录。");
    }
    const submission = this.context.board.atomically(() => {
      const submitted = this.context.board.submitItem(itemId, agentId, summary, { runId, skipReview, mergeFailed, commitSha });
      this.context.runtime.markRunSubmitted(runId, summary);
      return submitted;
    });
    if (mergeFailed) return { ...submission, mergeConflict: true };
    if (skipReview) return submission;
    if (outside === null || outside.length) return { ...submission, ...(await this.stopForScope(submission.item, outside)) };
    return { ...submission, ...(await this.handleSubmission(submission.item, agentId, summary)) };
  }

  checkVersion(item: BoardItem, expected: unknown, actor: string, runId?: string): void {
    const { version } = submissionRef(item);
    const latest = runId && this.context.board.latestItemEvent(item.id, "review.requested");
    if (expected === version && (!latest || latest.payload.runId === runId)) return;
    this.context.board.appendEvent(actor, "review.stale", { version, expected, runId }, item.id);
    throw new KernelError("审核版本已过期，请刷新后查看当前提交。", 409, "STALE_REVIEW");
  }

  private currentSubmission(item: BoardItem) {
    if (this.context.disposed) return null;
    const fresh = this.context.board.getItem(item.id);
    if (!fresh || fresh.status !== "active" || fresh.ownerState !== "reviewing") return null;
    const expected = submissionRef(item).version;
    const { version } = submissionRef(fresh);
    if (version === expected) return fresh;
    this.context.board.appendEvent("tianqing-secretary", "review.stale", { version, expected }, item.id);
    return null;
  }

  /** Call only while holding the card's queue (see WorktreeService.forItem). */
  private async stopForScope(item: BoardItem, outside: string[] | null) {
    if (outside === null) {
      this.stallReview(item, "无法读取 Git 改动，请人工核对改动范围。");
      return { item: this.context.board.getItem(item.id)! };
    }
    return this.reviewNow(item.id, "tianqing-secretary", "changes", `以下文件超出允许的改动范围，请撤销这些改动：\n${outside.join("\n")}`);
  }

  private async handleSubmission(
    item: BoardItem,
    authorId: string,
    submitSummary: string,
  ): Promise<{ peerReviewRunId?: string }> {
    const itemId = item.id;
    const policy = this.context.resolveItemAutonomy(item);

    if (policy.review !== "peer") {
      return {};
    }

    if (this.context.budget.isExhausted()) {
      this.context.board.flagHighlight(
        itemId,
        "tianqing-secretary",
        `预算已耗尽，无法发起交叉审核，请人工审核「${item.title}」。`,
      );
      return {};
    }

    if ((Array.isArray(item.payload.failedReviewers) && item.payload.failedReviewers.length > 0) || item.payload.spotCheck) {
      this.context.board.amendItem({
        itemId,
        actor: "tianqing-secretary",
        payloadPatch: { failedReviewers: [], spotCheck: null },
        reason: "peer-review:new-submission",
      });
    }
    if (this.startSelfCheck(item, authorId, submitSummary)) {
      return {};
    }
    return this.continueToReviewNow(item, authorId, submitSummary, policy.reviewer);
  }

  private startSelfCheck(item: BoardItem, authorId: string, submitSummary: string): boolean {
    const author = this.context.runtime.getAgent(authorId);
    if (!author || !this.context.config.selfCheckAdapters.includes(author.adapter)) return false;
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
    const queued = this.context.runtime.enqueueRun(authorId, prompt, {
      sliceId: item.id,
      purpose: "self_check",
      freshSession: true,
      requireSubmission: false,
    });
    this.context.board.amendItem({
      itemId: item.id,
      actor: "tianqing-secretary",
      payloadPatch: { selfCheck: { by: authorId, runId: queued.runId, ...submissionRef(item) } },
      reason: "self-check:requested",
    });
    this.context.board.appendEvent("tianqing-secretary", "review.self_check", { itemId: item.id, authorId, runId: queued.runId }, item.id);
    this.context.runtime.trackBackground(queued.done
      .catch(() => null)
      .then(() => this.context.worktree.forItem(item.id, async () => {
        const fresh = this.currentSubmission(item);
        if (!fresh) return;
        await this.continueToReviewNow(fresh, authorId, submitSummary, this.context.resolveItemAutonomy(fresh).reviewer);
      }))
      .catch((error) => this.reportBackgroundFailure(item.id, error)));
    return true;
  }

  reportBackgroundFailure(itemId: string, error: unknown): void {
    if (this.context.disposed || !this.context.board.getItem(itemId)) return;
    this.context.board.flagHighlight(itemId, "tianqing-secretary",
      `自查后进入审核时出错，请人工检查：${error instanceof Error ? error.message : String(error)}`);
  }

  continueToReview(
    item: BoardItem,
    authorId: string,
    submitSummary: string,
    preferredReviewer?: string,
  ): Promise<{ peerReviewRunId?: string }> {
    return this.context.worktree.forItem(item.id, async () => {
      // The card may have moved on while this waited behind another step of the same card.
      const fresh = this.context.board.getItem(item.id);
      if (!fresh || fresh.status !== "active" || fresh.ownerState !== "reviewing" ||
          submissionRef(fresh).version !== submissionRef(item).version) return {};
      return this.continueToReviewNow(fresh, authorId, submitSummary, preferredReviewer);
    });
  }

  private async continueToReviewNow(
    item: BoardItem,
    authorId: string,
    submitSummary: string,
    preferredReviewer?: string,
  ): Promise<{ peerReviewRunId?: string }> {
    const itemId = item.id;
    if (item.payload.selfCheck) {
      const workspace = this.context.runtime.getAgent(authorId)?.cwd ?? this.context.runtime.getWorkspaceDir();
      const outside = await this.context.worktree.outsideAllowedPaths(item, workspace);
      if (outside === null || outside.length) {
        await this.stopForScope(item, outside);
        return {};
      }
      try {
        const commitSha = await this.context.worktree.snapshotSubmission(item, workspace);
        if (commitSha !== submissionRef(item).commitSha) {
          const runId = (item.payload.selfCheck as { runId: string }).runId;
          item = this.context.board.submitItem(item.id, authorId, submitSummary, { commitSha, runId, skipReview: false }).item;
        }
      } catch {
        this.stallReview(item, "自查后无法保存改动，请检查工作副本。");
        return {};
      }
    }
    const acceptanceCommand =
      typeof item.payload.acceptanceCommand === "string" ? item.payload.acceptanceCommand.trim() : "";
    if (this.context.config.preReviewCheck && acceptanceCommand) {
      // Free machine check first; only a passing submission costs a model review.
      this.startAcceptanceCheck(item, authorId, submitSummary, acceptanceCommand, preferredReviewer);
      return {};
    }
    return this.requestPeerReview(item, authorId, submitSummary, preferredReviewer);
  }

  /**
   * The card remembers that a check is under way, so a restart before the result
   * can find the card and run the check again.
   */
  private startAcceptanceCheck(
    item: BoardItem,
    authorId: string,
    submitSummary: string,
    command: string,
    preferredReviewer?: string,
  ): void {
    const marked = this.context.board.amendItem({
      itemId: item.id,
      actor: "tianqing-secretary",
      payloadPatch: { pendingCheck: { version: submissionRef(item).version, command } },
      reason: "acceptance:started",
    });
    void this.checkThenReview(marked, authorId, submitSummary, command, preferredReviewer).catch((err) => {
      const fresh = this.checkFinished(marked);
      if (!fresh) return;
      this.context.board.flagHighlight(
        item.id,
        "tianqing-secretary",
        `自动验收出错，改为直接交叉审核：${err instanceof Error ? err.message : String(err)}`,
      );
      this.requestPeerReview(fresh, authorId, submitSummary, preferredReviewer);
    });
  }

  /** Returns the current submission with the check mark cleared, or null when the submission moved on. */
  private checkFinished(item: BoardItem): BoardItem | null {
    const fresh = this.currentSubmission(item);
    if (!fresh || !fresh.payload.pendingCheck) return fresh;
    return this.context.board.amendItem({
      itemId: item.id, actor: "tianqing-secretary", payloadPatch: { pendingCheck: null }, reason: "acceptance:finished",
    });
  }

  /** Run the acceptance check again for a card whose check was cut off by a restart. */
  resumeAcceptanceCheck(itemId: string): void {
    const item = this.context.board.getItem(itemId);
    const pending = item?.payload.pendingCheck as { version?: number; command?: string } | undefined;
    if (!item || item.status !== "active" || item.ownerState !== "reviewing") return;
    if (!pending?.command || pending.version !== submissionRef(item).version) return;
    if (!this.context.config.enabled || this.context.budget.isExhausted()) {
      const cleared = this.checkFinished(item) ?? item;
      this.stallReview(cleared, "自动验收因重启中断，请人工审核。");
      return;
    }
    const summary = String((item.payload.lastSubmission as { summary?: string } | undefined)?.summary ?? "");
    this.startAcceptanceCheck(item, this.submissionAuthor(item), summary, pending.command,
      this.context.resolveItemAutonomy(item).reviewer);
  }

  private async checkThenReview(
    item: BoardItem,
    authorId: string,
    submitSummary: string,
    command: string,
    preferredReviewer?: string,
  ): Promise<void> {
    const scratch = await this.context.worktree.createScratchWorktree(this.context.runtime.getWorkspaceDir(), `check-${item.id}`, item);
    if (!scratch) {
      const fresh = this.checkFinished(item);
      if (fresh) this.requestPeerReview(fresh, authorId, submitSummary, preferredReviewer);
      return;
    }
    let result: { passed: boolean; exitCode: number | null; output: string };
    try {
      result = await runAcceptanceCommand(command, scratch.path, ACCEPTANCE_TIMEOUT_MS);
    } finally {
      await this.context.worktree.removeScratchWorktree(scratch);
    }
    const fresh = this.checkFinished(item);
    if (!fresh) return;
    const tail = result.output.slice(-1500);
    this.context.board.appendEvent(
      "tianqing-secretary",
      "review.check",
      { itemId: item.id, ...submissionRef(item), command, passed: result.passed, exitCode: result.exitCode, outputTail: tail.slice(-500) },
      item.id,
    );
    if (result.passed) {
      const checked = fresh.payload.acceptanceLadder
        ? this.context.board.amendItem({ itemId: item.id, actor: "tianqing-secretary", payloadPatch: { acceptanceLadder: null } })
        : fresh;
      this.requestPeerReview(checked, authorId, submitSummary, preferredReviewer, { passedCheck: command });
      return;
    }
    const exit = result.exitCode ?? "超时";
    const lastLine = tail.trim().split(/\r?\n/).filter(Boolean).at(-1)?.slice(0, 200) ?? "";
    this.climbAcceptanceLadder(fresh, `${command} 退出码 ${exit}${lastLine ? `：${lastLine}` : ""}`,
      `自动验收没通过（${command}，退出码 ${exit}）。请修好后重新提交。输出末尾：\n${tail}`,
      findEnvironmentProblem(result.output));
  }

  /**
   * A failed acceptance check does not count as a review rejection. The author retries at depth high, then max;
   * the third failure hands the task to a fallback member; a failure after that, or no budget, goes to a person.
   * A failure caused by the machine rather than the code goes to a person straight away.
   */
  private climbAcceptanceLadder(
    item: BoardItem,
    reason: string,
    comment: string,
    environment: { label: string; line: string } | null = null,
  ): void {
    const actor = "tianqing-secretary";
    const { board, budget } = this.context;
    const author = this.submissionAuthor(item);
    const rejectionCount = Number(item.payload.rejectionCount ?? 0);
    const previous = item.payload.acceptanceLadder as AcceptanceLadder | undefined;
    const ongoing = previous && (previous.author === author || previous.handedTo === author) ? previous : undefined;
    const attempts: AcceptanceAttempt[] = [...(ongoing?.attempts ?? []), {
      by: author, effort: ongoing?.current === author ? ongoing.effort : null, reason, at: new Date().toISOString(),
    }];
    const ladder: AcceptanceLadder = {
      author: ongoing?.author ?? author, failures: attempts.length, current: author, effort: null, next: "human",
      ...(ongoing?.handedTo ? { handedTo: ongoing.handedTo } : {}), attempts,
    };
    const fallback = ongoing?.handedTo || attempts.length < 3 ? null : this.pickAcceptanceFallback(author);
    const stop = (why: string) => {
      const stopped = board.amendItem({ itemId: item.id, actor, reason: "acceptance:failed", payloadPatch: { acceptanceLadder: ladder } });
      this.escalateReviewToHuman(stopped, actor, `${why}请决定如何继续。\n${describeAttempts(attempts)}\n\n${comment}`, rejectionCount);
    };
    if (environment) {
      return stop(`自动验收没通过，看起来是运行环境的问题（${environment.label}），不是代码的问题，让成员重做也修不好（出错的那一行：${environment.line}）。`);
    }
    if (ongoing?.handedTo) return stop(`接手的 ${author} 提交后自动验收仍没通过，一共 ${attempts.length} 次。`);
    if (budget.isExhausted()) return stop(`自动验收没通过 ${attempts.length} 次，预算已用完，不再加码。`);
    if (attempts.length >= 3 && !fallback) return stop(`自动验收没通过 ${attempts.length} 次，找不到可以接手的成员。`);

    if (fallback) {
      ladder.next = "handover";
      ladder.current = ladder.handedTo = fallback;
    } else {
      ladder.effort = attempts.length === 1 ? "high" : "max";
      ladder.next = attempts.length === 1 ? "retry_high" : "retry_max";
    }
    board.amendItem({ itemId: item.id, actor, reason: "acceptance:failed", payloadPatch: { acceptanceLadder: ladder } });
    const reviewed = board.reviewItem(item.id, "changes", comment, actor, { rejectionCount, check: true });
    if (!fallback) {
      this.rerunAfterChanges(reviewed.item, reviewed.previousOwner, comment, { reviewerId: actor }, ladder.effort ?? undefined);
      return;
    }
    const stuck = this.handOverFailedTask(reviewed.item, author, fallback, attempts, comment);
    if (stuck) {
      board.amendItem({ itemId: item.id, actor, reason: "acceptance:handover-failed", payloadPatch: {
        acceptanceLadder: { ...ladder, next: "human", current: stuck.owner },
      } });
      this.requestTransferDecision(stuck.item, `${stuck.message}\n${describeAttempts(attempts)}`, false);
    }
  }

  private pickAcceptanceFallback(authorId: string): string | null {
    const members = new Set(this.context.runtime.taskMembers().map((member) => member.id));
    return this.context.config.acceptanceFallbackAgents.find((id) => id !== authorId && members.has(id)) ?? null;
  }

  /**
   * The fallback member takes over the same working copy with every earlier failure reason.
   * Returns where the task is parked when the hand-over or the first run cannot start.
   */
  private handOverFailedTask(
    item: BoardItem, from: string, to: string, attempts: AcceptanceAttempt[], comment: string,
  ): { item: BoardItem; owner: string; message: string } | null {
    const { board, runtime } = this.context;
    const reason = `自动验收连续 ${attempts.length} 次没通过，交给 ${to} 接手。`;
    let assigned: BoardItem;
    try {
      assigned = board.transferTask(item.id, { from, to, reason, at: new Date().toISOString() });
    } catch (error) {
      const waiting = board.restoreOwnership(item.id, from, from, "waiting", reason) ?? item;
      return { item: waiting, owner: from, message: `无法把任务交给 ${to}，请决定如何继续：${String(error)}` };
    }
    const prompt = [
      `Take over task [${item.id}] "${item.title}" in the existing working copy. ${item.summary}`,
      `The previous author's submissions failed the acceptance check ${attempts.length} times:`,
      attempts.map((attempt, index) =>
        `${index + 1}. ${attempt.by} (${attempt.effort ? `depth ${attempt.effort}` : "usual depth"}): ${attempt.reason}`).join("\n"),
      comment,
      'Inspect the current files, make the acceptance check pass and run `keel submit "<summary>"` when ready.',
    ].join("\n\n");
    try {
      runtime.enqueueRun(to, prompt, {
        sliceId: item.id, purpose: "task", requireSubmission: true,
        skipReview: this.context.resolveItemAutonomy(assigned).review === "none",
      });
      return null;
    } catch (error) {
      // The new owner could not start: let a person decide instead of leaving the task idle.
      const waiting = board.restoreOwnership(item.id, to, to, "waiting", reason) ?? assigned;
      return { item: waiting, owner: to, message: `${to} 接手后无法开始运行，请检查运行设置并决定如何继续：${String(error)}` };
    }
  }

  private needsKeyReview(item: BoardItem, authorId: string): boolean {
    if (item.payload.critical === true) return true;
    const chain = item.payload.escalationChain;
    if (!Array.isArray(chain) || chain.at(-1)?.to !== authorId) return false;
    const tier = this.context.runtime.getAgent(authorId)?.costTier ?? 2;
    return this.context.runtime.taskMembers().every((member) => (member.costTier ?? 2) <= tier);
  }

  private requestPeerReview(
    item: BoardItem,
    authorId: string,
    submitSummary: string,
    preferredReviewer?: string,
    options: { exclude?: ReadonlySet<string>; passedCheck?: string; spotCheck?: boolean; serverRetry?: boolean; waiting?: boolean } = {},
  ): { peerReviewRunId?: string } {
    const itemId = item.id;
    const { passedCheck, spotCheck } = options;
    const exclude = new Set(options.exclude);
    const chain = item.payload.escalationChain;
    if (Array.isArray(chain)) {
      for (const transfer of chain) {
        if (typeof transfer?.from === "string") exclude.add(transfer.from);
        if (typeof transfer?.to === "string") exclude.add(transfer.to);
      }
    }
    if (Array.isArray(item.payload.previousAuthors)) {
      for (const previous of item.payload.previousAuthors) exclude.add(String(previous));
    }
    const reviewer = this.pickPeerReviewer(authorId, preferredReviewer, exclude, spotCheck || this.needsKeyReview(item, authorId));
    if (!reviewer) {
      if (options.waiting) return {};
      this.context.board.flagHighlight(
        itemId,
        "tianqing-secretary",
        `没有其他可用成员进行交叉审核，请人工审核「${item.title}」。`,
      );
      return {};
    }

    // Read in the background; the review run waits for it before it starts.
    const diffSummary = this.context.worktree.getDiffSummary(itemId, this.context.runtime.getWorkspaceDir())
      .catch(() => null);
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

    const queued = this.context.runtime.enqueueRun(reviewer.id, prompt, {
      sliceId: item.id,
      purpose: "review",
      serverRetry: options.serverRetry,
      reviewItemId: item.id,
      reviewDiff: diffSummary,
      useWorktree: false,
      requireSubmission: false,
    });

    this.context.board.appendEvent(
      "tianqing-secretary",
      "review.requested",
      {
        itemId: item.id,
        reviewerId: reviewer.id,
        authorId,
        ...submissionRef(item),
        runId: queued.runId,
      },
      item.id,
    );

    return { peerReviewRunId: queued.runId };
  }

  resumeReview(item: BoardItem): boolean {
    const summary = String((item.payload.lastSubmission as { summary?: string })?.summary ?? "");
    const first = (item.payload.spotCheck as { by?: string } | undefined)?.by;
    const exclude = new Set(Array.isArray(item.payload.failedReviewers) ? item.payload.failedReviewers.map(String) : []);
    if (first) exclude.add(first);
    const result = this.requestPeerReview(item, this.submissionAuthor(item), summary, this.context.resolveItemAutonomy(item).reviewer,
      { exclude, spotCheck: Boolean(first), waiting: true });
    if (!result.peerReviewRunId) return false;
    this.context.board.amendItem({ itemId: item.id, actor: "tianqing-secretary", payloadPatch: { reviewWait: null } });
    return true;
  }

  handleReviewRunFinished(itemId: string, runId: string, reviewerId: string, reason: string, failure: Record<string, unknown> = {}): void {
    const requested = this.context.db
      .prepare(
        `SELECT seq, payload FROM ledger_events
         WHERE kind = 'review.requested' AND ref_id = ? AND json_extract(payload, '$.runId') = ?
         ORDER BY seq DESC LIMIT 1`,
      )
      .get(itemId, runId) as { seq: number; payload: string } | undefined;
    if (!requested) return;
    const later = this.context.db
      .prepare(
        `SELECT 1 FROM ledger_events
         WHERE ref_id = ? AND seq > ?
           AND ((kind = 'review.verdict' AND actor = ?) OR kind = 'review.requested')
         LIMIT 1`,
      )
      .get(itemId, requested.seq, reviewerId);
    if (later) return;
    const item = this.context.board.getItem(itemId);
    if (!item || item.status !== "active" || item.ownerState !== "reviewing") return;

    const requestPayload = JSON.parse(requested.payload) as { authorId?: unknown; version?: number };
    if (requestPayload.version !== undefined && requestPayload.version !== submissionRef(item).version) return;
    const lastSubmission = item.payload.lastSubmission as { by?: unknown; summary?: unknown } | undefined;
    const authorId =
      typeof requestPayload.authorId === "string"
        ? requestPayload.authorId
        : typeof lastSubmission?.by === "string"
          ? lastSubmission.by
          : (item.owner ?? "");
    const previous = Array.isArray(item.payload.failedReviewers) ? item.payload.failedReviewers.map(String) : [];
    if (failure.retryServer && !this.context.budget.isExhausted()) {
      this.requestPeerReview(item, authorId, String(lastSubmission?.summary ?? ""), reviewerId, {
        exclude: new Set(previous), spotCheck: Boolean(item.payload.spotCheck), serverRetry: true,
      });
      return;
    }
    if (failure.environmentIssue) {
      const issue = String(failure.environmentIssue);
      const history = (item.payload.reviewFailures ?? {}) as Record<string, number>;
      const now = Date.now();
      if (now - (history[issue] ?? 0) < repeatWindowMs) {
        this.stallReview(item, reason);
        return;
      }
      const waiting = this.context.board.amendItem({ itemId, actor: "tianqing-secretary", payloadPatch: {
        reviewWait: true, reviewFailures: { ...history, [issue]: now },
      } });
      if (!this.context.budget.isExhausted()) this.resumeReview(waiting);
      return;
    }
    const failedReviewers = [...previous, reviewerId];
    this.context.board.amendItem({
      itemId,
      actor: "tianqing-secretary",
      payloadPatch: { failedReviewers },
      reason: "peer-review:run-failed",
    });
    this.context.board.appendEvent(
      "tianqing-secretary",
      "review.run_failed",
      { itemId, reviewerId, runId, reason, attempt: failedReviewers.length },
      itemId,
    );

    const fresh = this.context.board.getItem(itemId)!;
    if (!this.context.config.enabled) {
      this.stallReview(fresh, "审核因重启中断，请人工审核。");
      return;
    }
    if (failedReviewers.length >= MAX_REVIEW_RUN_FAILURES) {
      this.stallReview(fresh, `审核已连续 ${failedReviewers.length} 次没有完成（最近一次：${reason}）。`);
      return;
    }
    if (this.context.budget.isExhausted()) {
      this.context.board.flagHighlight(itemId, "tianqing-secretary", `预算已耗尽，无法换人审核，请人工审核「${item.title}」。`);
      return;
    }
    const summary = typeof lastSubmission?.summary === "string" ? lastSubmission.summary : "";
    const firstReviewer = (fresh.payload.spotCheck as { by?: string } | undefined)?.by;
    const exclude = new Set(failedReviewers);
    if (firstReviewer) exclude.add(firstReviewer);
    const retried = this.requestPeerReview(fresh, authorId, summary, this.context.resolveItemAutonomy(fresh).reviewer,
      { exclude, spotCheck: Boolean(firstReviewer), waiting: true });
    if (!retried.peerReviewRunId) {
      this.stallReview(fresh, `找不到其他成员接手审核（${reason}）。`);
    }
  }

  private shouldSpotCheck(item: BoardItem, reviewerId: string): boolean {
    if (reviewerId === "human-owner" || reviewerId === "tianqing-secretary") return false;
    if (this.context.resolveItemAutonomy(item).review !== "peer") return false;
    if (item.payload.spotCheck) return false;
    if (this.context.budget.isExhausted()) return false;
    return this.context.random() < this.context.config.reviewSpotCheckRate;
  }

  private submissionAuthor(item: BoardItem): string {
    const by = (item.payload.lastSubmission as { by?: unknown } | undefined)?.by;
    return typeof by === "string" ? by : (item.owner ?? "");
  }

  stallReview(item: BoardItem, reason: string): void {
    if (this.context.config.conflictEscalation.includes("human")) {
      this.escalateReviewToHuman(item, "tianqing-secretary", reason, Number(item.payload.rejectionCount ?? 0));
      return;
    }
    this.context.board.amendItem({
      itemId: item.id,
      actor: "tianqing-secretary",
      payloadPatch: { reviewStalled: true, reviewWait: null },
      reason: "peer-review:stalled",
    });
    this.context.board.appendEvent("tianqing-secretary", "review.stalled", { itemId: item.id, reason }, item.id);
    this.context.board.flagHighlight(item.id, "tianqing-secretary", `审核已暂停：${reason}`);
  }

  submitPeerReview(
    itemId: string,
    reviewerId: string,
    verdict: PeerReviewVerdict,
    comment: string,
    review?: RunTokenContext,
  ): Promise<PeerReviewOutcome> {
    return this.context.worktree.forItem(itemId, () => this.reviewNow(itemId, reviewerId, verdict, comment, review));
  }

  /** Call only while holding the card's queue (see WorktreeService.forItem). */
  private async reviewNow(
    itemId: string,
    reviewerId: string,
    verdict: PeerReviewVerdict,
    comment: string,
    review?: RunTokenContext,
  ): Promise<PeerReviewOutcome> {
    if (verdict !== "approve" && verdict !== "changes" && verdict !== "escalate") {
      throw new KernelError(`Invalid peer review verdict: ${String(verdict)}`, 400, "INVALID_VERDICT");
    }
    const existing = this.context.board.getItem(itemId);
    if (!existing) {
      throw new KernelError(`Board item not found: ${itemId}`, 400, "ITEM_NOT_FOUND");
    }
    if (review) this.checkVersion(existing, review.reviewVersion, reviewerId, review.runId);
    if (existing.ownerState !== "reviewing") {
      throw new KernelError(
        `Slice ${itemId} is not awaiting review (current ownerState=${existing.ownerState}).`,
        409,
        "ITEM_NOT_REVIEWING",
      );
    }
    const author = this.submissionAuthor(existing);
    if (!SELF_REVIEW_ALLOWED.has(reviewerId) && (reviewerId === author || reviewerId === existing.owner)) {
      throw new KernelError("不能审核自己提交的任务。", 403, "SELF_REVIEW");
    }

    this.context.board.appendEvent(reviewerId, "review.verdict", { itemId, reviewerId, verdict, ...submissionRef(existing) }, itemId);

    if (verdict === "escalate") {
      const rejectionCount = Number(existing.payload.rejectionCount ?? 0);
      const escalateComment = comment || "审核成员判断存在分歧，请人类决策。";
      this.recordEscalatedReview(existing, reviewerId, "escalate", escalateComment, rejectionCount);
      return this.escalateReviewToHuman(this.context.board.getItem(itemId)!, reviewerId, escalateComment, rejectionCount);
    }

    if (verdict === "approve" && this.shouldSpotCheck(existing, reviewerId)) {
      const author = this.submissionAuthor(existing);
      const summary = String((existing.payload.lastSubmission as { summary?: unknown } | undefined)?.summary ?? "");
      const second = this.requestPeerReview(existing, author, summary, this.context.resolveItemAutonomy(existing).reviewer,
        { exclude: new Set([reviewerId]), spotCheck: true });
      if (second.peerReviewRunId) {
        this.context.board.amendItem({
          itemId,
          actor: "tianqing-secretary",
          payloadPatch: { spotCheck: { by: reviewerId, comment, runId: second.peerReviewRunId } },
          reason: "peer-review:spot-check",
        });
        this.context.board.appendEvent(
          "tianqing-secretary",
          "review.spot_check",
          { itemId, firstReviewerId: reviewerId, runId: second.peerReviewRunId },
          itemId,
        );
      }
      return { item: this.context.board.getItem(itemId)! };
    }

    if (verdict === "approve") {
      const merge = await this.context.worktree.mergeForApproval(existing, this.context.runtime.getWorkspaceDir());
      if (merge.conflict) {
        return { item: this.context.board.getItem(itemId)!, mergeConflict: true };
      }
      if (merge.blocked) {
        return { item: this.context.board.getItem(itemId)!, mergeBlocked: true };
      }
      const reviewed = this.context.board.reviewItem(itemId, "approve", comment, reviewerId);
      return { item: reviewed.item };
    }

    // verdict === "changes"
    const cascade = this.context.config.claimMode === "cascade";
    // A transfer clears both fields; a count without a recorded author belongs to the current author.
    const counted = existing.payload.rejectionAuthor;
    const prevRejections = typeof counted === "string" && counted !== author
      ? 0 : Number(existing.payload.rejectionCount ?? 0);
    const nextRejections = prevRejections + 1;
    if (nextRejections >= this.context.config.maxRejectionsBeforeEscalate || (cascade && this.context.budget.isExhausted())) {
      this.recordEscalatedReview(existing, reviewerId, "changes", comment, nextRejections);
      const fresh = this.context.board.getItem(itemId)!;
      const transfer = escalateTask(this.context, fresh, `${existing.owner} 被退回 ${nextRejections} 次：${comment || "无补充说明"}`);
      if (transfer.status === "transferred") return { item: transfer.item, rerunId: transfer.rerunId };
      if (transfer.status === "waiting") return { item: transfer.item };
      if (transfer.status === "decision") return { item: transfer.item, escalated: true, divergence: transfer.divergence };
      return this.escalateReviewToHuman(
        fresh,
        reviewerId,
        `已连续被退回 ${nextRejections} 次（最新意见：${comment || "无补充说明"}），请决定如何继续。`,
        nextRejections,
      );
    }

    this.context.board.amendItem({
      itemId,
      actor: reviewerId,
      payloadPatch: { rejectionCount: nextRejections, rejectionAuthor: author },
      reason: "peer-review:changes",
    });
    const reviewed = this.context.board.reviewItem(itemId, "changes", comment, reviewerId, {
      rejectionCount: nextRejections,
    });

    const rerunId = this.rerunAfterChanges(
      reviewed.item,
      reviewed.previousOwner,
      comment,
      { reviewerId },
    );

    return { item: this.context.board.getItem(itemId)!, rerunId };
  }

  private recordEscalatedReview(
    item: BoardItem,
    reviewerId: string,
    verdict: "changes" | "escalate",
    comment: string,
    rejectionCount: number,
  ): void {
    this.context.board.amendItem({
      itemId: item.id,
      actor: reviewerId,
      payloadPatch: {
        rejectionCount,
        ...(verdict === "changes" ? { rejectionAuthor: this.submissionAuthor(item) } : {}),
        pendingEscalation: null,
        lastReview: {
          ...submissionRef(item),
          verdict,
          comment,
          by: reviewerId,
          at: new Date().toISOString(),
          escalated: true,
        },
      },
      reason: verdict === "escalate" ? "peer-review:escalate" : "peer-review:rejection-threshold",
    });
    this.context.board.appendEvent(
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

  requestTransferDecision(item: BoardItem, reason: string, hasSubmission: boolean): BoardItem {
    const secretary = "tianqing-secretary";
    if (hasSubmission) {
      const reviewing = this.context.board.restoreOwnership(item.id, item.owner!, item.owner, "reviewing", reason)!;
      return this.escalateReviewToHuman(reviewing, secretary, reason, Number(item.payload.rejectionCount ?? 0)).divergence;
    }
    return this.context.board.openDivergence(secretary, `任务转交失败：${item.title}`, reason, [
      { id: "retry", proposedBy: item.owner!, label: "让原负责人重试", rationale: "在现有工作副本上继续。" },
      { id: "pause", proposedBy: secretary, label: "暂停任务", rationale: "保留当前进度，稍后手动分配。" },
    ], { refItemId: item.id, reason: "task_transfer_failed", links: { derivedFrom: [item.id] } });
  }

  private escalateReviewToHuman(
    item: BoardItem,
    reviewerId: string,
    reason: string,
    rejectionCount: number,
  ): { item: BoardItem; escalated: true; divergence: BoardItem } {
    const authorId = item.owner ?? "member";
    const lastSubmission = item.payload.lastSubmission as { summary?: string } | undefined;
    const divergence = this.context.board.openDivergence(
      reviewerId,
      `审核升级：${item.title}`,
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
          label: `按 ${reviewerId} 审核意见修改`,
          rationale: reason,
        },
      ],
      {
        refItemId: item.id,
        reason: "peer_review_escalated",
        ...submissionRef(item),
        rejectionCount,
        reviewerId,
        links: { derivedFrom: [item.id] },
      },
    );
    return { item, escalated: true, divergence };
  }

  async applyEscalatedDivergenceDecision(
    divergence: BoardItem<DivergencePayload>,
    input: SovereignDecisionInput,
  ): Promise<{
    refItem?: BoardItem | null;
    rerunId?: string;
    dispatchedAgentId?: string;
    mergeConflict?: boolean;
    mergeBlocked?: boolean;
  }> {
    if (input.action !== "adopt") {
      return {};
    }
    if (divergence.payload.reason !== "peer_review_escalated" && divergence.payload.reason !== "task_transfer_failed") {
      return {};
    }
    const refItemId =
      typeof divergence.payload.refItemId === "string" && divergence.payload.refItemId.trim().length > 0
        ? divergence.payload.refItemId.trim()
        : null;
    if (!refItemId) {
      return {};
    }
    return this.context.worktree.forItem(refItemId, () => this.applyDecisionNow(divergence, input, refItemId));
  }

  private async applyDecisionNow(divergence: BoardItem<DivergencePayload>, input: SovereignDecisionInput, refItemId: string) {
    const refItem = this.context.board.getItem(refItemId);
    if (divergence.payload.reason === "task_transfer_failed") {
      const author = divergence.payload.options.find((option) => option.id === "retry")?.proposedBy;
      if (input.chosenOptionId !== "retry" || !author || refItem?.owner !== author || refItem.status !== "active" ||
          refItem.ownerState !== "waiting" || refItem.payload.pendingEscalation) return { refItem };
      const assigned = this.context.runtime.assignItem(refItemId, author, { prompt: input.note || undefined });
      return { refItem: assigned.item, rerunId: assigned.runId, dispatchedAgentId: author };
    }
    if (!refItem || refItem.status === "resolved" || refItem.ownerState !== "reviewing") {
      return { refItem };
    }

    const actor = input.actor ?? "human-owner";
    this.checkVersion(refItem, divergence.payload.version ?? 0, actor);
    const chosenOption = divergence.payload.options.find((opt) => opt.id === input.chosenOptionId);
    const note = input.note?.trim() || chosenOption?.rationale || "";

    // Option 1: Adopt current submission -> merge worktree first, then mark reviewed/approved & resolved.
    if (input.chosenOptionId === "opt-accept") {
      const merge = await this.context.worktree.mergeForApproval(refItem, this.context.runtime.getWorkspaceDir());
      if (merge.conflict) {
        return { refItem: this.context.board.getItem(refItemId), mergeConflict: true };
      }
      if (merge.blocked) {
        return { refItem: this.context.board.getItem(refItemId), mergeBlocked: true };
      }
      const reviewed = this.context.board.reviewItem(
        refItemId,
        "approve",
        note || `人类在决策面板采纳当前提交（分歧 ${divergence.id}）`,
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
      Boolean(this.context.runtime.getAgent(proposedBy)) &&
      this.context.runtime.getAgent(proposedBy)?.role === "member";

    // Reset rejection counter so the next cycle starts fresh after human intervention.
    this.context.board.amendItem({
      itemId: refItemId,
      actor,
      payloadPatch: { rejectionCount: 0 },
      reason: "sovereign:reset-rejection-count",
    });

    const feedback = note || `请按已选方案（${chosenOption?.label ?? input.chosenOptionId ?? "修订"}）修改并重新提交。`;

    if (isReassignToOtherMember && proposedBy) {
      this.context.board.reviewItem(refItemId, "changes", feedback, actor);
      this.context.board.releaseOwner(refItemId, actor, "idle");
      if (!this.context.budget.isExhausted()) {
        const prompt = [
          `Human sovereign resolved divergence [${divergence.id}] for task [${refItem.id}] "${refItem.title}" and assigned revision to you:`,
          feedback,
          `Please implement the chosen direction and submit via \`keel submit "<summary>"\`.`,
        ].join("\n\n");
        const assigned = this.context.runtime.assignItem(refItemId, proposedBy, { prompt });
        return { refItem: assigned.item, rerunId: assigned.runId, dispatchedAgentId: proposedBy };
      }
      return { refItem: this.context.board.getItem(refItemId) };
    }

    const reviewed = this.context.board.reviewItem(refItemId, "changes", feedback, actor);
    const rerunId = this.rerunAfterChanges(
      reviewed.item,
      reviewed.previousOwner,
      feedback,
      { divergenceId: divergence.id },
    );
    const dispatchedAgentId = rerunId ? reviewed.previousOwner ?? undefined : undefined;
    return { refItem: this.context.board.getItem(refItemId), rerunId, dispatchedAgentId };
  }

  resumeBudgetRevisions(): void {
    const { board, runtime, budget, config } = this.context;
    for (const item of board.listItems({ zone: "tasks", status: "active" })) {
      // A wait that asked for a specific depth is stored as { source, effort }.
      const wait = item.payload.budgetWait as RevisionSource | { source: RevisionSource; effort: RunEffort } | undefined;
      const source = wait && typeof wait === "object" && "source" in wait ? wait.source : wait;
      const effort = wait && typeof wait === "object" && "effort" in wait ? wait.effort : undefined;
      if (!source || !item.owner || item.ownerState !== "waiting" || !board.isLeafTaskClaimable(item)) continue;
      if (!config.enabled && source !== "human") continue;
      if (budget.isExhausted()) break;
      const agent = runtime.getAgent(item.owner);
      if (!agent || agent.unavailable) continue;
      const review = item.payload.lastReview as { comment: string };
      const runId = this.rerunAfterChanges(item, item.owner, review.comment, source, effort);
      if (runId) board.restoreOwnership(item.id, item.owner, item.owner, "editing", "budget-restored");
    }
  }

  rerunAfterChanges(
    item: BoardItem,
    previousOwner: string | null,
    feedback: string,
    source: RevisionSource,
    effort?: RunEffort,
  ): string | undefined {
    if (!previousOwner || !this.context.runtime.getAgent(previousOwner)) return undefined;
    if (this.context.budget.isExhausted()) {
      const { board } = this.context;
      const actor = "tianqing-secretary";
      board.amendItem({ itemId: item.id, actor, payloadPatch: { budgetWait: effort ? { source, effort } : source } });
      board.restoreOwnership(item.id, previousOwner, previousOwner, "waiting", "budget-exhausted");
      board.flagHighlight(item.id, actor, "预算用完，等待处理。预算恢复后，原负责人会继续修改。");
      return undefined;
    }
    const task = `[${item.id}] "${item.title}"`;
    const heading = source === "human"
      ? `Your submission for ${task} received change requests from review:`
      : "reviewerId" in source
        ? `Your submission for ${task} received change requests from peer reviewer ${source.reviewerId}:`
        : `Human sovereign resolved divergence [${source.divergenceId}] for ${task} with change requests:`;
    const prompt = [
      heading,
      feedback || "(No detailed comment provided; please inspect the slice and revise.)",
      'Please address the feedback and call `keel submit "<summary>"` when ready.',
    ].join("\n\n");
    return this.context.runtime.enqueueRun(previousOwner, prompt, {
      sliceId: item.id,
      purpose: "task",
      skipReview: this.context.resolveItemAutonomy(item).review === "none",
      requireSubmission: true,
      effort,
    }).runId;
  }
}
