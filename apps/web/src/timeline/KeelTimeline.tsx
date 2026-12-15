import { t, localized, formatDate, formatNumber } from "../lib/i18n";
import { ChevronDown, ChevronUp } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { Tip } from "../app/Tip";
import { useUi } from "../app/ui";
import type { LedgerEvent } from "@keel/shared";
import { PRODUCT_LABEL, actorName, describeEvent, relativeTime } from "../lib/labels";
import { useNeedsYou } from "../loop/needs-you";
import { useSociety } from "../store/society";
import { SegmentedControl } from "../ui/SegmentedControl";

const FILTERS = localized(() => ([
  { key: "all", label: t("keelTimeline.all"), kinds: null },
  { key: "work", label: t("keelTimeline.editsAndAssignments"), kinds: ["item.created", "item.amended", "owner.claimed", "owner.released", "proposal.submitted", "artifact.added", "item.submitted"] },
  { key: "talk", label: t("keelTimeline.mail"), kinds: ["mail.sent"] },
  { key: "decide", label: t("keelTimeline.discussionsAndDecisions"), kinds: ["divergence.opened", "divergence.resolved", "sovereign.decided", "briefing.created", "briefing.handled", "task.blocked", "highlight.flagged", "item.reviewed"] },
  { key: "runs", label: t("keelTimeline.runs"), kinds: ["run.queued", "run.started", "run.progress", "run.cancelled", "run.finished"] },
  {
    key: "autonomy",
    label: t("keelTimeline.automation"),
    kinds: ["secretary.recommended", "review.requested", "item.reviewed", "task.escalated", "task.escalation_waiting", "swarm.offered", "owner.claimed", "claim.contested", "budget.exhausted", "worktree.created", "worktree.merged", "worktree.conflict", "worktree.removed"],
  },
] as const));

/**
 * The dot says only what the state colors say: amber when it now waits on you, red when something
 * is stuck or failed, green when something got done. Everything else is a grey dot.
 */
const DOT: Partial<Record<string, string>> = {
  "task.escalated": "bg-attention",
  "task.escalation_waiting": "bg-attention",
  "item.submitted": "bg-attention",
  "divergence.opened": "bg-attention",
  "budget.exhausted": "bg-danger",
  "worktree.conflict": "bg-danger",
  "task.blocked": "bg-danger",
  "worktree.merged": "bg-write",
  "artifact.added": "bg-write",
  "item.reviewed": "bg-write",
  "sovereign.decided": "bg-write",
  "divergence.resolved": "bg-write",
};

type Entry = { event: LedgerEvent; text: string; times: number };

/** The same sentence several times in a row becomes one line with "×3". */
function mergeRepeats(events: LedgerEvent[], describe: (event: LedgerEvent) => string): Entry[] {
  const out: Entry[] = [];
  for (const event of events) {
    const text = describe(event);
    const last = out.at(-1);
    if (last && last.text === text && last.event.refId === event.refId) last.times += 1;
    else out.push({ event, text, times: 1 });
  }
  return out;
}

/** The keel: the append-only ledger, newest first. Nothing here is ever rewritten. */
export function KeelTimeline() {
  const ui = useUi();
  const events = useSociety((s) => s.events);
  const items = useSociety((s) => s.items);
  const agents = useSociety((s) => s.agents);
  const needs = useNeedsYou();
  // Folded by default: one line of the latest event, and what is waiting on you.
  const { activityOpen: open, setActivityOpen } = ui;
  const setOpen = (next: boolean | ((was: boolean) => boolean)) => setActivityOpen(typeof next === "function" ? next(open) : next);
  const [filter, setFilter] = useState<(typeof FILTERS)[number]["key"]>("all");
  const target = ui.activityTarget;
  useEffect(() => {
    if (target) {
      setOpen(true);
      setFilter("all");
    }
  }, [target]);

  const visible = useMemo(() => {
    const kinds = FILTERS.find((f) => f.key === filter)?.kinds as readonly string[] | null;
    return events
      .filter((event) => event.kind !== "run.output" && (!kinds || kinds.includes(event.kind)))
      .filter((event) => !target || (target.kind === "item" ? event.refId === target.id : event.actor === target.id))
      .slice(-120)
      .reverse();
  }, [events, filter, target]);
  const latest = visible[0];
  const latestCard = latest?.refId && items.has(latest.refId) ? latest.refId : null;

  return (
    <section aria-label={PRODUCT_LABEL.activity} className="shrink-0 border-t border-line bg-surface">
      <div className="flex min-h-10 flex-wrap items-center gap-x-3 gap-y-1 px-4 py-1">
        <button
          id="activity-toggle"
          type="button"
          aria-expanded={open}
          aria-controls="keel-ledger"
          onClick={() => setOpen((v) => !v)}
          className="flex shrink-0 items-center gap-1.5 text-body font-medium text-ink-2 hover:text-ink"
        >
          {open ? <ChevronDown size={15} strokeWidth={1.75} /> : <ChevronUp size={15} strokeWidth={1.75} />}
          {PRODUCT_LABEL.activity}
        </button>
        {target && (
          <button type="button" className="btn btn-sm max-w-[55%]" onClick={() => ui.openActivity(null)}>
            <span className="truncate">{target.kind === "item" ? items.get(target.id)?.title ?? target.id : actorName(target.id, agents)}</span>
            <span className="shrink-0">{t("keelTimeline.clearFilter")}</span>
          </button>
        )}
        {!open && latest && (latestCard ? (
          // On the canvas this flies to the card; in the other views it opens it.
          <Tip content={t("keelTimeline.goToCard")}>
            <button
              type="button"
              className="min-w-0 flex-1 truncate rounded-[6px] px-1 text-left text-body text-ink-3 hover:bg-ink/[0.04] hover:text-ink-2"
              onClick={(event) => (ui.view === "canvas" ? ui.focusItem(latestCard) : ui.openItem(latestCard, { returnFocus: event.currentTarget }))}
            >
              {describeEvent(latest, items, agents)}
              <span className="ml-2 text-meta">{relativeTime(latest.at)}</span>
            </button>
          </Tip>
        ) : (
          <p className="min-w-0 flex-1 truncate text-body text-ink-3" aria-live="off">
            {describeEvent(latest, items, agents)}
            <span className="ml-2 text-meta">{relativeTime(latest.at)}</span>
          </p>
        ))}
        {!open && needs.count > 0 && (
          <button
            type="button"
            className="status-entry ml-auto h-7"
            aria-label={t("keelTimeline.needsYouOpenAssistant", { value1: needs.count })}
            onClick={() => ui.openAssistant()}
          >
            <span className="chip chip-attention">{t("keelTimeline.needsYou", { value1: needs.count })}</span>
          </button>
        )}
        {open && (
          <div className="flex min-w-0 flex-1 overflow-x-auto max-sm:basis-full">
            <SegmentedControl
              size="sm"
              aria-label={t("keelTimeline.filterActivity")}
              value={filter}
              onChange={setFilter}
              segments={FILTERS.map((f) => ({ value: f.key, label: f.label }))}
            />
          </div>
        )}
      </div>
      {open && (
        <ol id="keel-ledger" className="max-h-[min(240px,32vh)] overflow-y-auto border-t border-line px-4 py-1.5">
          {visible.length === 0 && <li className="py-3 text-body text-ink-3">{t("keelTimeline.noActivityInThisCategoryYet")}</li>}
          {mergeRepeats(visible, (event) => describeEvent(event, items, agents)).map(({ event, text, times }) => {
            const target = event.refId && items.has(event.refId) ? event.refId : null;
            return (
              <li key={event.seq}>
                <button
                  type="button"
                  disabled={!target}
                  onClick={(e) => target && ui.openItem(target, { returnFocus: e.currentTarget })}
                  className="flex w-full items-center gap-2.5 rounded-[6px] px-1.5 py-1 text-left text-body enabled:hover:bg-ink/[0.04] disabled:cursor-default"
                >
                  <span className={`size-1.5 shrink-0 rounded-full ${DOT[event.kind] ?? "bg-line-strong"}`} aria-hidden="true" />
                  <span className="min-w-0 flex-1 truncate text-ink">{text}</span>
                  {times > 1 && <span className="chip chip-neutral tabular-nums">×{formatNumber(times)}</span>}
                  <Tip content={`#${formatNumber(event.seq)} · ${formatDate(event.at, { dateStyle: "medium", timeStyle: "medium" })}`}>
                    <span className="shrink-0 text-meta text-ink-3">{relativeTime(event.at)}</span>
                  </Tip>
                </button>
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}
