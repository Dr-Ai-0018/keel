import { t, localized, formatDate, formatNumber } from "../lib/i18n";
import { ChevronDown, ChevronUp } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { Tip } from "../app/Tip";
import { useUi } from "../app/ui";
import { PRODUCT_LABEL, actorName, describeEvent } from "../lib/labels";
import { useNeedsYou } from "../loop/needs-you";
import { useSociety } from "../store/society";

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

const DOT: Partial<Record<string, string>> = {
  "secretary.recommended": "bg-intent",
  "review.requested": "bg-attention",
  "task.escalated": "bg-attention",
  "task.escalation_waiting": "bg-attention",
  "swarm.offered": "bg-mail",
  "claim.contested": "bg-attention",
  "budget.exhausted": "bg-danger",
  "worktree.created": "bg-read",
  "worktree.merged": "bg-decision",
  "worktree.conflict": "bg-danger",
  "owner.claimed": "bg-write",
  "artifact.added": "bg-write",
  "item.submitted": "bg-attention",
  "item.reviewed": "bg-decision",
  "run.progress": "bg-read",
  "item.created": "bg-write",
  "item.amended": "bg-write",
  "proposal.submitted": "bg-write",
  "mail.sent": "bg-mail",
  "run.started": "bg-read",
  "divergence.opened": "bg-attention",
  "highlight.flagged": "bg-attention",
  "task.blocked": "bg-danger",
  "sovereign.decided": "bg-decision",
  "divergence.resolved": "bg-decision",
  "intent.set": "bg-intent",
};

function time(iso: string): string {
  return formatDate(iso, { timeStyle: "medium" });
}

/** The keel: the append-only ledger, newest first. Nothing here is ever rewritten. */
export function KeelTimeline() {
  const ui = useUi();
  const events = useSociety((s) => s.events);
  const items = useSociety((s) => s.items);
  const agents = useSociety((s) => s.agents);
  const needs = useNeedsYou();
  // Folded by default: one line of the latest event, and what is waiting on you.
  const [open, setOpen] = useState(false);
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
          <button type="button" className="btn h-7 min-h-0 max-w-[55%]" onClick={() => ui.openActivity(null)}>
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
              <span className="mr-2 font-mono text-meta tabular-nums">#{formatNumber(latest.seq)}</span>
              {describeEvent(latest, items, agents)}
            </button>
          </Tip>
        ) : (
          <p className="min-w-0 flex-1 truncate text-body text-ink-3" aria-live="off">
            <span className="mr-2 font-mono text-meta tabular-nums">#{formatNumber(latest.seq)}</span>
            {describeEvent(latest, items, agents)}
          </p>
        ))}
        {!open && needs.count > 0 && (
          <button
            type="button"
            className="ml-auto h-6 shrink-0 rounded-full border border-attention-line bg-attention-soft px-2.5 text-label font-medium text-attention tabular-nums hover:border-attention"
            aria-label={t("keelTimeline.needsYouOpenAssistant", { value1: needs.count })}
            onClick={() => ui.openAssistant()}
          >
            {t("keelTimeline.needsYou", { value1: needs.count })}
          </button>
        )}
        {open && (
          <div className="flex min-w-0 flex-1 gap-1 overflow-x-auto max-sm:basis-full" role="group" aria-label={t("keelTimeline.filterActivity")}>
            {FILTERS.map((f) => (
              <button
                key={f.key}
                type="button"
                aria-pressed={filter === f.key}
                onClick={() => setFilter(f.key)}
                className={`h-6 shrink-0 rounded-full px-2.5 text-label ${filter === f.key ? "bg-ink text-white" : "text-ink-2 hover:bg-ink/5"}`}
              >
                {f.label}
              </button>
            ))}
          </div>
        )}
      </div>
      {open && (
        <ol id="keel-ledger" className="max-h-[min(240px,32vh)] overflow-y-auto border-t border-line px-4 py-1.5">
          {visible.length === 0 && <li className="py-3 text-body text-ink-3">{t("keelTimeline.noActivityInThisCategoryYet")}</li>}
          {visible.map((event) => {
            const target = event.refId && items.has(event.refId) ? event.refId : null;
            const text = describeEvent(event, items, agents);
            return (
              <li key={event.seq}>
                <button
                  type="button"
                  disabled={!target}
                  onClick={(e) => target && ui.openItem(target, { returnFocus: e.currentTarget })}
                  className="flex w-full items-center gap-2.5 rounded-[6px] px-1.5 py-1 text-left text-body enabled:hover:bg-ink/[0.04] disabled:cursor-default"
                >
                  <span className="w-11 shrink-0 font-mono text-meta text-ink-3 tabular-nums">#{formatNumber(event.seq)}</span>
                  <span className={`size-1.5 shrink-0 rounded-full ${DOT[event.kind] ?? "bg-line-strong"}`} aria-hidden="true" />
                  <span className="min-w-0 flex-1 truncate text-ink">{text}</span>
                  <span className="shrink-0 font-mono text-meta text-ink-3">{time(event.at)}</span>
                </button>
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}
