import { t } from "../lib/i18n";
import { type BoardItem } from "@keel/shared";
import { Eye, Square } from "lucide-react";
import { useId, useRef, useState } from "react";
import { toast } from "sonner";
import { api } from "../lib/api";
import { actorName } from "../lib/labels";
import { society } from "../store/society";
import { useConfirm } from "../ui/ConfirmDialog";

import { report } from "./run-errors";

export function Notice({ tone, icon, children }: { tone: "attention" | "danger"; icon: React.ReactNode; children: React.ReactNode }) {
  const cls = tone === "danger" ? "border-danger/40 bg-danger-soft text-danger" : "border-attention-line bg-attention-soft text-attention";
  return (
    <p className={`flex gap-2 rounded-[8px] border px-3 py-2 text-body leading-relaxed ${cls}`}>
      <span className="mt-0.5 shrink-0">{icon}</span>
      <span>{children}</span>
    </p>
  );
}

export function CancelButton({ runId, disabled }: { runId: string; disabled: boolean }) {
  const [busy, setBusy] = useState(false);
  const [confirm, dialog] = useConfirm();
  return (
    <>
    {dialog}
    <button
      type="button"
      className="btn btn-sm px-2 text-body"
      disabled={busy || disabled}
      onClick={async () => {
        const ok = await confirm({
          title: t("taskActions.cancelRunConfirmTitle"),
          description: t("taskActions.cancelRunConfirmBody"),
          confirmLabel: t("taskActions.cancelRun"),
          cancelLabel: t("taskActions.keepRunning"),
          tone: "danger",
        });
        if (!ok) return;
        setBusy(true);
        try {
          await api.cancelRun(runId);
          toast(t("taskActions.runCancelled"), { description: t("taskActions.taskRemainsAssignedAndCanBeReassigned") });
          society.refreshNow();
        } catch (err) {
          report(err, t("taskActions.couldNotCancelRun"));
        } finally {
          setBusy(false);
        }
      }}
    >
      <Square size={12} aria-hidden="true" />
      {busy ? t("taskActions.cancelling") : t("taskActions.cancelRun")}
    </button>
    </>
  );
}

export function ApproveSubtask({ item, disabled }: { item: BoardItem; disabled: boolean }) {
  const [busy, setBusy] = useState(false);
  return (
    <div className="flex items-center gap-2 rounded-[8px] border border-attention-line bg-attention-soft px-3 py-2">
      <p className="min-w-0 flex-1 text-body text-attention">
        <b className="font-semibold">{t("taskActions.approvalRequired")}</b> · {actorName(item.author)} {t("taskActions.createdThisSubtaskApproveItBeforeAssigning")}</p>
      <button
        type="button"
        className="btn btn-primary h-7 min-h-0"
        disabled={busy || disabled}
        onClick={async () => {
          setBusy(true);
          try {
            await api.approveSubtask(item.id);
            toast.success(t("taskActions.subtaskApproved"));
            society.refreshNow();
          } catch (err) {
            report(err, t("taskActions.couldNotApproveSubtask"));
          } finally {
            setBusy(false);
          }
        }}
      >
        {t("taskActions.approveSubtask")}
      </button>
    </div>
  );
}

export function ReviewBox({ item, summary, by, disabled, legacy, peer = false }: { item: BoardItem; summary?: string; by: string | null; disabled: boolean; legacy: boolean; peer?: boolean }) {
  const commentId = useId();
  const errorId = useId();
  const commentRef = useRef<HTMLTextAreaElement>(null);
  const [comment, setComment] = useState("");
  const [busy, setBusy] = useState<"approve" | "changes" | null>(null);
  const [error, setError] = useState<string | null>(null);

  const send = async (verdict: "approve" | "changes") => {
    if (verdict === "changes" && !comment.trim()) {
      setError(t("taskActions.enterAChangeRequestSoTheMemberCan"));
      commentRef.current?.focus();
      return;
    }
    setBusy(verdict);
    setError(null);
    try {
      const version = (item.payload.lastSubmission as { version?: number } | undefined)?.version ?? 0;
      const result = await api.review(item.id, verdict, comment.trim() || undefined, version);
      if (verdict === "approve") toast.success(t("taskActions.approvedAndCompleted", { value1: item.title }));
      else toast(t("taskActions.changesRequestedWillReviseAndRerun", { value1: actorName(by) }), { description: result.runId ? t("taskActions.newRun", { value1: result.runId }) : undefined });
      setComment("");
      society.refreshNow();
    } catch (err) {
      report(err, t("taskActions.couldNotSubmitReview"));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="rounded-[10px] border-[1.5px] border-attention bg-attention-soft/60 px-3 py-2.5" role="group" aria-label={t("taskActions.review")}>
      <div className="flex items-center gap-1.5 text-body font-semibold text-attention">
        <Eye size={14} aria-hidden="true" />
        {t("secretaryDock.reviewRequired")}{by && <span className="font-normal text-ink-2">· {actorName(by)} {t("taskActions.submitted")}</span>}
      </div>
      {peer && !legacy && <p className="mt-0.5 text-meta text-ink-2">{t("taskActions.noPeerIsReviewingReviewTheSubmittedWork")}</p>}
      {legacy ? (
        <p className="mt-1 text-body text-ink-2">{t("taskActions.thisTaskWasSubmittedButNoReviewRecord")}</p>
      ) : (
        summary && <p className="mt-1 text-body leading-relaxed whitespace-pre-wrap text-ink">{summary}</p>
      )}
      <label htmlFor={commentId} className="mt-2 block text-label text-ink-2">
        {t("taskActions.reviewCommentRequiredForChanges")}
      </label>
      <textarea
        id={commentId}
        ref={commentRef}
        rows={2}
        className="field mt-1 resize-none bg-surface"
        value={comment}
        disabled={disabled}
        aria-invalid={Boolean(error)}
        aria-describedby={error ? errorId : undefined}
        onChange={(event) => {
          setComment(event.target.value);
          if (error) setError(null);
        }}
        placeholder={t("taskActions.describeTheChangesNeeded")}
      />
      {error && <p id={errorId} role="alert" className="mt-1 text-label text-danger">{error}</p>}
      <div className="mt-2 flex gap-2">
        <button type="button" className="btn btn-primary" disabled={disabled || busy !== null} onClick={() => void send("approve")}>
          {busy === "approve" ? t("decisionTheater.submitting") : t("taskActions.approve")}
        </button>
        <button type="button" className="btn" disabled={disabled || busy !== null} onClick={() => void send("changes")}>
          {busy === "changes" ? t("decisionTheater.submitting") : t("runHistory.requestChanges")}
        </button>
      </div>
    </div>
  );
}
