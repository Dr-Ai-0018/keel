import { formatNumber, t, localized } from "../lib/i18n";
import type { SecretaryBriefing } from "@keel/shared";
import { AlertTriangle, Bot, ChevronDown, ChevronUp, Eye, Gauge, GitFork, ListChecks, Sparkles } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { useNarrow, useUi } from "../app/ui";
import { api } from "../lib/api";
import { briefingText, budgetReasonText } from "../lib/autonomy";
import { PRODUCT_LABEL, actorName, relativeTime } from "../lib/labels";
import { useNeedsYou } from "../loop/needs-you";
import { useTaskStages } from "../loop/stages";
import { society, useSociety } from "../store/society";

const KIND = localized(() => ({
  "divergence.opened": { icon: GitFork, tone: "text-attention", label: t("divergenceNode.discussion") },
  "task.blocked": { icon: AlertTriangle, tone: "text-danger", label: t("itemLoopPanel.blocked") },
  "highlight.flagged": { icon: Sparkles, tone: "text-attention", label: t("secretaryDock.finding") },
} as const));
const BUDGET_KIND = localized(() => ({ icon: Gauge, tone: "text-danger", label: t("secretaryDock.budget") } as const));

/** Loop work waiting on you; not secretary briefings, but she points at them all the same. */
const INBOX = localized(() => ({
  blocked: { icon: AlertTriangle, tone: "text-danger", label: t("itemLoopPanel.blocked"), action: t("secretaryDock.viewDetails") },
  review: { icon: Eye, tone: "text-attention", label: t("secretaryDock.reviewRequired"), action: t("secretaryDock.viewReview") },
  approve: { icon: ListChecks, tone: "text-attention", label: t("secretaryDock.subtaskApprovalRequired"), action: t("secretaryDock.viewAndApprove") },
  unsubmitted: { icon: AlertTriangle, tone: "text-attention", label: t("secretaryDock.runEndedWithoutSubmission"), action: t("secretaryDock.viewDetails") },
  failed: { icon: AlertTriangle, tone: "text-danger", label: t("secretaryDock.runFailed"), action: t("secretaryDock.viewDetails") },
} as const));

/**
 * The secretary sits beside the human, not above the swarm: quiet by default,
 * it only surfaces divergences, blocks and highlights, and never decides.
 */
export function SecretaryDock({ hidden, openRequest = 0 }: { hidden: boolean; /** Bumped from outside to unfold the dock. */ openRequest?: number }) {
  const ui = useUi();
  const items = useSociety((s) => s.items);
  const running = useSociety((s) => s.running);
  const connection = useSociety((s) => s.connection);
  const [expanded, setExpanded] = useState(false);
  const [acking, setAcking] = useState<string | null>(null);
  // null = follow the briefings (folded when quiet); a boolean is the human's own choice.
  const [userFolded, setUserFolded] = useState<boolean | null>(null);
  const bodyId = useId();
  const narrow = useNarrow();

  const { briefings: open, inbox, count: pending } = useNeedsYou();
  // Same "in progress" as the goal card: someone on it and nothing waiting on you.
  const owned = useTaskStages().underway;
  const busy = Object.keys(running).length;
  const shown = expanded ? open : open.slice(0, 3);

  // Something new is worth unfolding for, even if the human folded the dock earlier.
  const seen = useRef(pending);
  useEffect(() => {
    if (pending > seen.current) setUserFolded(null);
    seen.current = pending;
  }, [pending]);
  useEffect(() => {
    if (openRequest > 0) setUserFolded(false);
  }, [openRequest]);
  if (hidden) return null;
  // On a phone the open dock covers most of the screen: it stays a pill with its count until tapped.
  const folded = userFolded ?? (narrow || (pending === 0 && connection !== "offline"));
  const status = connection === "offline" ? t("secretaryDock.disconnected") : pending > 0 ? t("secretaryDock.pendingItems", { value1: pending }) : t("secretaryDock.nothingPending");

  const acknowledge = async (briefing: SecretaryBriefing) => {
    setAcking(briefing.id);
    try {
      await api.acknowledge(briefing.id);
      society.refreshNow();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("secretaryDock.couldNotMarkAsRead"));
    } finally {
      setAcking(null);
    }
  };

  return (
    <aside
      aria-label={PRODUCT_LABEL.assistant}
      className={`panel pointer-events-auto absolute top-3 right-3 z-20 flex max-h-[calc(100%-24px)] max-w-[calc(100%-24px)] flex-col ${folded ? "w-auto rounded-full" : "w-[300px]"}`}
    >
      <button
        type="button"
        aria-expanded={!folded}
        aria-controls={bodyId}
        aria-label={t("secretaryDock.schedulingAssistant", { value1: status, value2: folded ? t("secretaryDock.expand") : t("secretaryDock.collapse") })}
        onClick={() => setUserFolded(!folded)}
        className={`flex w-full shrink-0 items-center gap-2.5 text-left ${folded ? "rounded-full py-1.5 pr-3 pl-1.5" : "rounded-t-[inherit] px-3.5 pt-3 pb-2"} hover:bg-ink/[0.02]`}
      >
        <span ref={ui.secretaryAnchor} className="grid size-8 shrink-0 place-items-center rounded-full bg-write-soft text-write" aria-hidden="true">
          <Bot size={19} strokeWidth={1.75} />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-body font-semibold">{PRODUCT_LABEL.assistant}</span>
          <span className={`block text-label ${connection === "offline" ? "text-danger" : "text-ink-3"}`}>
            {folded ? status : t("secretaryDock.membersRunningTasksInProgress", { value1: busy, value2: owned })}
          </span>
        </span>
        {pending > 0 && (
          <span className="rounded-full bg-attention-soft px-2 py-px text-label font-medium text-attention tabular-nums" aria-hidden="true">
            {formatNumber(pending)}
          </span>
        )}
        {folded ? (
          <ChevronDown size={15} strokeWidth={1.75} className="text-ink-3" aria-hidden="true" />
        ) : (
          <ChevronUp size={15} strokeWidth={1.75} className="text-ink-3" aria-hidden="true" />
        )}
      </button>

      {!folded && (
        <div id={bodyId} className="min-h-0 overflow-y-auto overscroll-contain">
          {connection === "offline" ? (
            <p className="px-3.5 pb-3.5 text-body leading-relaxed text-danger">{t("secretaryDock.disconnectedUpdatesWillSyncWhenTheConnectionReturns")}</p>
          ) : pending === 0 ? (
            <p className="px-3.5 pb-3.5 text-body leading-relaxed text-ink-2">{t("secretaryDock.nothingPendingDecisionsReviewsAndIssuesThatNeed")}</p>
          ) : (
            <ul className="border-t border-line">
              {inbox.map((entry) => {
                const meta = INBOX[entry.kind];
                const Icon = meta.icon;
                const exists = items.has(entry.itemId);
                return (
                  <li key={`${entry.kind}:${entry.itemId}`} className="border-b border-line px-3.5 py-2.5 last:border-b-0">
                    <div className={`flex items-center gap-1.5 text-label ${meta.tone}`}>
                      <Icon size={13} strokeWidth={2} aria-hidden="true" />
                      <span className="font-medium">{meta.label}</span>
                      {entry.agentId && <span className="ml-auto text-ink-3">{actorName(entry.agentId)}</span>}
                    </div>
                    <div className="mt-0.5 text-body leading-snug font-medium">{entry.title}</div>
                    <div className="mt-2 flex gap-1.5">
                      <button
                        type="button"
                        className={`btn h-7 min-h-0 ${entry.kind === "review" ? "btn-primary" : ""}`}
                        disabled={!exists}
                        onClick={(event) => ui.openItem(entry.itemId, { returnFocus: event.currentTarget })}
                      >
                        {meta.action}
                      </button>
                    </div>
                  </li>
                );
              })}
              {shown.map((briefing) => {
                // The kernel files "budget exhausted" as a highlight with no card and an English summary.
                const isBudget = budgetReasonText(briefing.summary) !== null;
                const meta = isBudget ? BUDGET_KIND : KIND[briefing.triggerKind];
                const Icon = meta.icon;
                const isDivergence = briefing.triggerKind === "divergence.opened";
                const exists = items.has(briefing.refItemId);
                return (
                  <li key={briefing.id} className="border-b border-line px-3.5 py-2.5 last:border-b-0">
                    <div className={`flex items-center gap-1.5 text-label ${meta.tone}`}>
                      <Icon size={13} strokeWidth={2} aria-hidden="true" />
                      <span className="font-medium">{meta.label}</span>
                      <span className="ml-auto text-ink-3">{relativeTime(briefing.createdAt)}</span>
                    </div>
                    <div className="mt-0.5 text-body leading-snug font-medium">{briefing.headline.replace(/^[^：]+：/, "")}</div>
                    <p className="mt-0.5 line-clamp-2 text-body leading-relaxed text-ink-2">{briefingText(briefing.summary)}</p>
                    <div className="mt-2 flex gap-1.5">
                      {isBudget ? (
                        <>
                          <button type="button" className="btn h-7 min-h-0" onClick={(event) => ui.openSettings({ returnFocus: event.currentTarget })}>
                            {t("secretaryDock.adjustBudget")}
                          </button>
                          <button type="button" className="btn btn-ghost h-7 min-h-0 text-ink-2" disabled={acking === briefing.id} onClick={() => void acknowledge(briefing)}>
                            {acking === briefing.id ? t("secretaryDock.marking") : t("itemDrawer.markAsRead")}
                          </button>
                        </>
                      ) : isDivergence ? (
                        <button
                          type="button"
                          className="btn btn-primary h-7 min-h-0"
                          disabled={!exists}
                          onClick={(event) => ui.openTheater(briefing.refItemId, { returnFocus: event.currentTarget })}
                        >
                          {t("itemDrawer.viewDecision")}
                        </button>
                      ) : (
                        <>
                          <button
                            type="button"
                            className="btn h-7 min-h-0"
                            disabled={!exists}
                            onClick={(event) => ui.openItem(briefing.refItemId, { returnFocus: event.currentTarget })}
                          >
                            {t("secretaryDock.viewDetails")}
                          </button>
                          <button
                            type="button"
                            className="btn btn-ghost h-7 min-h-0 text-ink-2"
                            disabled={acking === briefing.id}
                            onClick={() => void acknowledge(briefing)}
                          >
                            {acking === briefing.id ? t("secretaryDock.marking") : t("itemDrawer.markAsRead")}
                          </button>
                        </>
                      )}
                    </div>
                  </li>
                );
              })}
              {open.length > 3 && (
                <li>
                  <button type="button" className="w-full px-3.5 py-2 text-left text-body text-ink-2 hover:bg-ink/[0.03]" onClick={() => setExpanded((v) => !v)}>
                    {expanded ? t("secretaryDock.collapse") : t("secretaryDock.more", { value1: open.length - 3 })}
                  </button>
                </li>
              )}
            </ul>
          )}
        </div>
      )}
    </aside>
  );
}
