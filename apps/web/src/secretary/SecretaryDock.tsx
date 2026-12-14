import { formatNumber, t, localized } from "../lib/i18n";
import type { SecretaryBriefing } from "@keel/shared";
import { AlertTriangle, Bot, ChevronDown, ChevronRight, ChevronUp, Eye, Gauge, GitFork, ListChecks, Sparkles, type LucideIcon } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { toast } from "sonner";
import { useNarrow, useUi } from "../app/ui";
import { api } from "../lib/api";
import { briefingText, budgetReasonText } from "../lib/autonomy";
import { PRODUCT_LABEL, actorName, relativeTime } from "../lib/labels";
import type { InboxKind } from "../loop/hooks";
import { useNeedsYou } from "../loop/needs-you";
import { society, useSociety } from "../store/society";

type GroupKey = InboxKind | "divergence" | "budget" | "finding";
interface GroupMeta {
  icon: LucideIcon;
  tone: string;
  label: string;
  /** What opening a row does, read out with the card name. */
  action: string;
}

/** One group per kind of thing waiting, in this order: stuck work first, notes from the assistant last. */
const GROUPS = localized((): Record<GroupKey, GroupMeta> => ({
  blocked: { icon: AlertTriangle, tone: "text-danger", label: t("itemLoopPanel.blocked"), action: t("secretaryDock.viewDetails") },
  failed: { icon: AlertTriangle, tone: "text-danger", label: t("secretaryDock.runFailed"), action: t("secretaryDock.viewDetails") },
  divergence: { icon: GitFork, tone: "text-attention", label: t("divergenceNode.discussion"), action: t("itemDrawer.viewDecision") },
  review: { icon: Eye, tone: "text-attention", label: t("secretaryDock.reviewRequired"), action: t("secretaryDock.viewReview") },
  approve: { icon: ListChecks, tone: "text-attention", label: t("secretaryDock.subtaskApprovalRequired"), action: t("secretaryDock.viewAndApprove") },
  unsubmitted: { icon: AlertTriangle, tone: "text-attention", label: t("secretaryDock.runEndedWithoutSubmission"), action: t("secretaryDock.viewDetails") },
  budget: { icon: Gauge, tone: "text-danger", label: t("secretaryDock.budget"), action: t("secretaryDock.adjustBudget") },
  finding: { icon: Sparkles, tone: "text-attention", label: t("secretaryDock.finding"), action: t("secretaryDock.viewDetails") },
}));
const ORDER: GroupKey[] = ["blocked", "failed", "divergence", "review", "approve", "unsubmitted", "budget", "finding"];

interface Row {
  key: string;
  title: string;
  /** A second, quieter line: when the assistant said it and what it noticed. */
  detail?: string;
  /** The member it is about. */
  aside?: string;
  /** null when the card behind it is gone. */
  open: ((from: HTMLElement) => void) | null;
  briefing?: SecretaryBriefing;
}

/**
 * The assistant sits beside the human, not above the members: quiet by default, it lists
 * what waits on you, one line each, grouped by kind, and never decides.
 */
export function SecretaryDock({ hidden, openRequest = 0 }: { hidden: boolean; /** Bumped from outside to unfold the dock. */ openRequest?: number }) {
  const ui = useUi();
  const items = useSociety((s) => s.items);
  const running = useSociety((s) => s.running);
  const connection = useSociety((s) => s.connection);
  const [acking, setAcking] = useState<string | null>(null);
  const [foldedGroups, setFoldedGroups] = useState<ReadonlySet<GroupKey>>(new Set());
  // null = follow the briefings (folded when quiet); a boolean is the human's own choice.
  const [userFolded, setUserFolded] = useState<boolean | null>(null);
  const bodyId = useId();
  const narrow = useNarrow();

  const { briefings, inbox, count: pending } = useNeedsYou();
  const busy = Object.keys(running).length;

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
  const waiting = pending > 0 ? t("secretaryDock.pendingItems", { value1: pending }) : t("secretaryDock.nothingPending");
  const working = busy === 0 ? null : busy === 1 ? t("secretaryDock.membersWorkingOne") : t("secretaryDock.membersWorking", { value1: busy });
  const status = connection === "offline" ? t("secretaryDock.disconnected") : working ? `${waiting} · ${working}` : waiting;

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

  const groups = new Map<GroupKey, Row[]>();
  const add = (key: GroupKey, row: Row) => groups.set(key, [...(groups.get(key) ?? []), row]);
  for (const entry of inbox) {
    add(entry.kind, {
      key: `${entry.kind}:${entry.itemId}`,
      title: entry.title,
      aside: entry.agentId ? actorName(entry.agentId) : undefined,
      open: items.has(entry.itemId) ? (from) => ui.openItem(entry.itemId, { returnFocus: from }) : null,
    });
  }
  for (const briefing of briefings) {
    // The kernel files "budget exhausted" as a highlight with no card and an English summary.
    const isBudget = budgetReasonText(briefing.summary) !== null;
    const kind: GroupKey = isBudget ? "budget" : briefing.triggerKind === "divergence.opened" ? "divergence" : briefing.triggerKind === "task.blocked" ? "blocked" : "finding";
    const exists = items.has(briefing.refItemId);
    add(kind, {
      key: briefing.id,
      title: briefing.headline.replace(/^[^：]+：/, ""),
      // The time goes on the quiet line so the title keeps the width.
      detail: `${relativeTime(briefing.createdAt)} · ${briefingText(briefing.summary)}`,
      briefing,
      open: isBudget
        ? (from) => ui.openSettings({ returnFocus: from })
        : !exists
          ? null
          : kind === "divergence"
            ? (from) => ui.openTheater(briefing.refItemId, { returnFocus: from })
            : (from) => ui.openItem(briefing.refItemId, { returnFocus: from }),
    });
  }
  const toggleGroup = (key: GroupKey) =>
    setFoldedGroups((prev) => {
      const next = new Set(prev);
      if (!next.delete(key)) next.add(key);
      return next;
    });

  return (
    <aside
      aria-label={PRODUCT_LABEL.assistant}
      className={`panel pointer-events-auto absolute top-3 right-3 z-20 flex max-h-[calc(100%-24px)] max-w-[calc(100%-24px)] flex-col ${folded ? "w-auto rounded-full" : "w-[320px]"}`}
    >
      <button
        type="button"
        aria-expanded={!folded}
        aria-controls={bodyId}
        aria-label={t("secretaryDock.schedulingAssistant", { value1: status, value2: folded ? t("secretaryDock.expand") : t("secretaryDock.collapse") })}
        onClick={() => setUserFolded(!folded)}
        className={`flex w-full shrink-0 items-center gap-2.5 text-left ${folded ? "rounded-full py-1.5 pr-3 pl-1.5" : "rounded-t-[inherit] px-3.5 pt-3 pb-2.5"} hover:bg-ink/[0.02]`}
      >
        <span ref={ui.secretaryAnchor} className="grid size-8 shrink-0 place-items-center rounded-full bg-write-soft text-write" aria-hidden="true">
          <Bot size={19} strokeWidth={1.75} />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-body font-semibold">{PRODUCT_LABEL.assistant}</span>
          <span className={`block truncate text-label ${connection === "offline" ? "text-danger" : "text-ink-3"}`}>{status}</span>
        </span>
        {folded && pending > 0 && (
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
            <ul className="border-t border-line pb-1.5">
              {ORDER.filter((key) => groups.has(key)).map((key) => {
                const meta = GROUPS[key];
                const rows = groups.get(key)!;
                const Icon = meta.icon;
                const open = !foldedGroups.has(key);
                return (
                  <li key={key} className="border-b border-line pb-1 last:border-b-0" data-group={key}>
                    <button
                      type="button"
                      aria-expanded={open}
                      aria-label={t("secretaryDock.groupToggle", { value1: meta.label, value2: rows.length, value3: open ? t("secretaryDock.collapse") : t("secretaryDock.expand") })}
                      onClick={() => toggleGroup(key)}
                      className={`flex w-full items-center gap-1.5 px-3.5 pt-2 pb-1 text-left text-label font-medium hover:bg-ink/[0.02] ${meta.tone}`}
                    >
                      <Icon size={13} strokeWidth={2} aria-hidden="true" />
                      <span>{meta.label}</span>
                      <span className="rounded-full bg-ink/[0.05] px-1.5 text-meta leading-[18px] text-ink-2 tabular-nums">{formatNumber(rows.length)}</span>
                      <ChevronDown size={14} strokeWidth={1.75} className={`ml-auto text-ink-3 transition-transform duration-150 ${open ? "" : "-rotate-90"}`} aria-hidden="true" />
                    </button>
                    {open && (
                      <ul>
                        {rows.map((row) => (
                          <DockRow key={row.key} row={row} action={meta.action} acking={acking === row.briefing?.id} onAcknowledge={acknowledge} />
                        ))}
                      </ul>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
    </aside>
  );
}

function DockRow({ row, action, acking, onAcknowledge }: { row: Row; action: string; acking: boolean; onAcknowledge: (briefing: SecretaryBriefing) => void }) {
  const { open, briefing } = row;
  return (
    <li className="group/row flex items-center gap-1 pr-2 pl-1.5">
      <button
        type="button"
        disabled={!open}
        aria-label={t("secretaryDock.openRow", { value1: action, value2: row.title })}
        onClick={(event) => open?.(event.currentTarget)}
        className="flex min-w-0 flex-1 items-center gap-2 rounded-[6px] px-2 py-1.5 text-left enabled:hover:bg-ink/[0.04] disabled:cursor-default disabled:text-ink-3"
      >
        <span className="min-w-0 flex-1">
          <span className="block truncate text-body leading-snug">{row.title}</span>
          {row.detail && <span className="block truncate text-label leading-snug text-ink-3">{row.detail}</span>}
        </span>
        {row.aside && <span className="shrink-0 self-start pt-px text-label text-ink-3">{row.aside}</span>}
        {open && <ChevronRight size={14} strokeWidth={1.75} className="shrink-0 text-ink-3 opacity-0 transition-opacity group-hover/row:opacity-100" aria-hidden="true" />}
      </button>
      {briefing && (
        <button type="button" className="btn btn-text btn-sm shrink-0 px-1.5 text-label" disabled={acking} onClick={() => onAcknowledge(briefing)}>
          {acking ? t("secretaryDock.marking") : t("itemDrawer.markAsRead")}
        </button>
      )}
    </li>
  );
}
