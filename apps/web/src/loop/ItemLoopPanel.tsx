import { t } from "../lib/i18n";
import { readKeelPayload, readWorkingFiles, type BoardItem, type PendingEscalation } from "@keel/shared";
import { AlertTriangle, Hourglass } from "lucide-react";
import { useEffect, useMemo, useRef } from "react";
import { Tip } from "../app/Tip";
import { resolveAutonomy } from "../lib/autonomy";
import { HUMAN_ID, actorName, relativeTime } from "../lib/labels";
import { lastReview, needsApproval } from "../lib/loop-types";
import { useSociety } from "../store/society";
import { AcceptanceLadderNote, EscalationNotice, ItemAutonomyEditor, SelfClaimNote, WorktreeBox } from "./AutonomyPanel";
import { useLatestRuns, useQueueLengths } from "./hooks";
import { peerReviewing } from "./status";

import { DetailGroup } from "../ui/DetailGroup";
import { FileOverlapNotice, WorkingFilesList } from "./WorkingFiles";
import { AssignForm } from "./AssignForm";
import { RunHistory } from "./RunHistory";
import { ApproveSubtask, CancelButton, Notice, ReviewBox } from "./TaskActions";

function hasChildren(item: BoardItem, items: Map<string, BoardItem>): boolean {
  for (const other of items.values()) {
    if (other.status === "superseded" || other.id === item.id) continue;
    const parent = (other.payload.keel as { parent?: unknown } | undefined)?.parent;
    if (parent === item.id) return true;
  }
  return false;
}

export function ItemLoopPanel({ item }: { item: BoardItem }) {
  const items = useSociety((s) => s.items);
  const events = useSociety((s) => s.events);
  const support = useSociety((s) => s.loopSupport);
  const connection = useSociety((s) => s.connection);
  const hasWorktree = useSociety((state) => Boolean(state.autonomyLedger.worktrees[item.id]));
  const latest = useLatestRuns().get(item.id);
  const live = latest && (latest.state === "queued" || latest.state === "running") ? latest : undefined;
  const queues = useQueueLengths();

  const review = lastReview(item);
  const pending = item.payload.pendingEscalation as PendingEscalation | undefined;
  const submission = item.payload.lastSubmission as { summary?: string; by?: string } | undefined;
  const blockedBy = useMemo(() => [...events].reverse().find((e) => e.kind === "task.blocked" && e.refId === item.id), [events, item.id]);
  // The member's own progress line; failing that (it never called `keel progress`), its latest message.
  const progress = useMemo(() => {
    if (!live) return undefined;
    const mine = [...events].reverse().filter((e) => e.payload.runId === live.runId);
    const line = mine.find((e) => (e.kind as string) === "run.progress") ?? mine.find((e) => e.kind === "run.output" && typeof e.payload.text === "string" && e.payload.text.trim());
    if (!line) return undefined;
    const text = String(line.payload.text ?? "").replace(/\s+/g, " ").trim();
    return { text: text.length > 140 ? `${text.slice(0, 140)}…` : text, fromOutput: (line.kind as string) !== "run.progress" };
  }, [events, live]);

  // The member submitted but its process has not exited yet (it is still wrapping up). Cancelling now
  // would throw the submission away (the kernel puts a reviewing card back to editing), so don't offer it.
  const wrappingUp = useMemo(
    () => live?.state === "running" && events.some((e) => (e.kind as string) === "item.submitted" && e.payload.runId === live.runId),
    [events, live],
  );

  const reviewing = item.status === "active" && item.ownerState === "reviewing";
  // Wait for the assigned reviewer before offering manual review.
  const peerLive = reviewing ? peerReviewing(latest) : null;
  const config = useSociety((s) => s.autonomy);
  const peerCard = resolveAutonomy(item, config).review === "peer";

  // The control just used (分配, 通过, 退回, 取消) unmounts as the card moves on. Park focus on the
  // drawer heading so it never falls to <body>, and Esc still closes the drawer.
  const sectionRef = useRef<HTMLElement>(null);
  const phase = `${live?.runId ?? ""}|${reviewing}|${item.status}|${item.ownerState}`;
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      if (document.activeElement && document.activeElement !== document.body) return;
      sectionRef.current?.closest('[role="dialog"]')?.querySelector<HTMLElement>("h2[tabindex]")?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [phase]);

  if (item.zone !== "tasks") return null;
  const unsupported = support === "no";
  // Writes made while the kernel is unreachable fail anyway; hold them until it is back.
  const offline = connection !== "live";
  const locked = unsupported || offline;
  const legacyDone = item.status === "active" && item.ownerState === "done";

  return (
    <section ref={sectionRef} aria-label={t("itemLoopPanel.assignmentAndReview")} className="mt-3 space-y-2.5">
      {unsupported && (
        <p className="rounded-[8px] border border-dashed border-line-strong px-3 py-2 text-body text-ink-3">
          {t("itemLoopPanel.actionsUnavailable")}
        </p>
      )}
      {!unsupported && offline && (
        <p role="status" className="rounded-[8px] border border-dashed border-line-strong px-3 py-2 text-body text-ink-3">
          {t("itemLoopPanel.offline")}
        </p>
      )}

      {needsApproval(item) && <ApproveSubtask item={item} disabled={locked} />}

      <SelfClaimNote item={item} />
      <EscalationNotice item={item} />
      <AcceptanceLadderNote item={item} />
      <FileOverlapNotice item={item} />

      {(reviewing || legacyDone) && !peerLive && live?.purpose !== "self_check" && (
        <ReviewBox item={item} summary={submission?.summary} by={submission?.by ?? item.owner} disabled={locked || legacyDone} legacy={legacyDone} peer={peerCard} />
      )}

      {live && (
        <div className="rounded-[var(--radius-control)] border border-line bg-surface-muted px-3 py-2" role="status">
          <div className="flex items-center gap-2 text-body">
            {live.state === "queued" ? <Hourglass size={14} className="text-ink-2" aria-hidden="true" /> : <span className="keel-breathe size-2 rounded-full bg-write" aria-hidden="true" />}
            <span className="min-w-0 flex-1">
              <b className="font-semibold">{actorName(live.agentId)}</b>
              {live.purpose === "self_check"
                ? live.state === "queued" ? t("itemLoopPanel.waitingForSelfCheck") : t("itemLoopPanel.runningASelfCheck")
                : live.purpose === "review"
                ? live.state === "queued"
                  ? t("itemLoopPanel.queuedForReview", { value1: submission?.by ? t("runHistory.ofSSubmission", { value1: actorName(submission.by) }) : "" })
                  : t("itemLoopPanel.reviewingPeerReviewResultsWillAppearHere", { value1: submission?.by ? t("runHistory.ofSSubmission", { value1: actorName(submission.by) }) : "" })
                : live.state === "queued"
                ? t("itemLoopPanel.queuedWaitingForTheMemberSCurrentTask", { value1: (queues.get(live.agentId) ?? 0) > 1 ? t("itemLoopPanel.tasksQueued", { value1: queues.get(live.agentId) }) : "" })
                : wrappingUp
                  ? t("itemLoopPanel.submittedFinishingTheRun")
                  : t("itemLoopPanel.runningStarted", { value1: relativeTime(live.at) })}
            </span>
            {!wrappingUp && <CancelButton runId={live.runId} disabled={locked} />}
          </div>
          {progress && (
            <Tip content={progress.fromOutput ? t("itemLoopPanel.noProgressUpdatesShowingTheLatestOutput") : null}>
              <p className="mt-1 text-body text-ink-2">
                {progress.fromOutput ? "… " : "› "}
                {progress.text}
              </p>
            </Tip>
          )}
        </div>
      )}

      {reviewing && item.payload.reviewStalled === true && (
        <Notice tone="attention" icon={<AlertTriangle size={14} aria-hidden="true" />}>
          {t("itemLoopPanel.reviewStalled")}
        </Notice>
      )}
      {item.ownerState === "waiting" && item.payload.budgetWait ? (
        <Notice tone="attention" icon={<Hourglass size={14} aria-hidden="true" />}>
          {t("itemLoopPanel.budgetWait")}
        </Notice>
      ) : item.ownerState === "waiting" && pending?.targetTier != null ? (
        <Notice tone="attention" icon={<Hourglass size={14} aria-hidden="true" />}>
          {t("labels.waitForTier", { tier: pending.targetTier })}
        </Notice>
      ) : !live && item.owner && item.ownerState === "waiting" && (
        <Notice tone="danger" icon={<AlertTriangle size={14} aria-hidden="true" />}>
          {t("itemLoopPanel.blocked")}{blockedBy ? `${t("common.separator")}${String(blockedBy.payload.reason ?? "")}` : ""}{t("itemLoopPanel.resolveTheIssueThenReassignTheTask")}
        </Notice>
      )}
      {!live && !reviewing && latest?.state === "unsubmitted" && item.ownerState !== "waiting" && item.status === "active" && (
        <Notice tone="attention" icon={<AlertTriangle size={14} aria-hidden="true" />}>
          {actorName(latest.agentId)} {t("itemLoopPanel.didNotSubmitOnTheLastRunCheck")}</Notice>
      )}
      {!live && !reviewing && latest?.state === "failed" && item.status === "active" && (
        <Notice tone="danger" icon={<AlertTriangle size={14} aria-hidden="true" />}>
          {t("itemLoopPanel.lastRunFailed", { member: actorName(latest.agentId) })}{latest.error ? `${t("common.separator")}${latest.error}` : ""}{t("common.period")}
        </Notice>
      )}
      {review?.verdict === "changes" && item.status === "active" && !reviewing && (
        <p className="border-l-2 border-attention pl-2 text-body text-ink-2">
          {!review.by || review.by === HUMAN_ID ? t("itemLoopPanel.previousChangeRequest") : t("itemLoopPanel.changesRequestedBy", { value1: actorName(review.by) })}
          {typeof item.payload.rejectionCount === "number" && review.by && review.by !== HUMAN_ID ? t("runHistory.attempt", { value1: item.payload.rejectionCount }) : ""}{t("common.separator")}<span className="text-ink">{review.comment}</span>
        </p>
      )}

      {item.status === "active" && !reviewing && !live && <AssignForm item={item} parent={hasChildren(item, items) || readKeelPayload(item).keel.kind === "milestone"} disabled={locked} />}

      {!unsupported && (
        <DetailGroup title={t("itemLoopPanel.runAndRecommendationHistory")}>
          <RunHistory item={item} />
        </DetailGroup>
      )}
      {readWorkingFiles(item) && (
        <DetailGroup title={t("workingFiles.title")}>
          <WorkingFilesList item={item} />
        </DetailGroup>
      )}
      {hasWorktree && (
        <DetailGroup title={t("itemLoopPanel.workingCopy")}>
          <WorktreeBox item={item} />
        </DetailGroup>
      )}
      <DetailGroup title={t("itemLoopPanel.automationSettings")}>
        <ItemAutonomyEditor item={item} />
      </DetailGroup>
    </section>
  );
}
