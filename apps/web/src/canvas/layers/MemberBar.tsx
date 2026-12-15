import type { AgentDescriptor } from "@keel/shared";
import { Panel } from "@xyflow/react";
import { PanelLeftClose, PanelLeftOpen } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { MemberTipContent, Tip } from "../../app/Tip";
import { useNarrow } from "../../app/ui";
import { t } from "../../lib/i18n";
import { actorName, agentColor, agentInitials } from "../../lib/labels";
import { dayKey, tallyOn, type MemberTally } from "../../store/member-tally";
import { useSociety } from "../../store/society";
import { useScene } from "../scene";
import { activityOf, type Activity } from "./activity";
import { BREATHE_PERIOD, phaseFromId } from "../../lib/phase";

/** Beyond this many, the rest fold into "+N" until asked for. */
const SHOWN = 6;
const COMPACT_KEY = "keel.memberBar.compact";
/** The zoom buttons' column in the top left, plus a gap and the bar's own bottom margin. */
const ZOOM_BUTTONS_ROOM = 136;

function nameOf(agent: AgentDescriptor): string {
  return actorName(agent.id) === agent.id ? agent.name : actorName(agent.id);
}

/** One line on what a member is doing; the bar and the token on the canvas say the same thing. */
export function statusText(activity: Activity, title: (id: string) => string): string {
  switch (activity.kind) {
    case "reviewing":
      return activity.ownerId
        ? t("memberBar.reviewing", { value1: actorName(activity.ownerId), value2: title(activity.itemId) })
        : t("memberBar.reviewingCard", { value1: title(activity.itemId) });
    case "working":
      return t("memberBar.working", { value1: title(activity.itemId) });
    case "reading":
      return t("memberBar.reading", { value1: title(activity.itemId) });
    case "blocked":
      return t("memberBar.blocked", { value1: title(activity.itemId) });
    case "submitted":
      return t("memberBar.submitted", { value1: title(activity.itemId) });
    case "holding":
      return t("memberBar.holding", { value1: title(activity.itemId) });
    case "running":
      return t("memberBar.running");
    case "error":
      return t("memberBar.error");
    case "idle":
      return t("memberBar.idle");
  }
}

/** How a member's day has gone so far: done, reviewed, sent back. */
export function todayText(tally: MemberTally, agentId: string, today: string): string {
  const day = tallyOn(tally, agentId, today);
  return day.done + day.reviewed + day.sentBack > 0
    ? t("memberBar.today", { value1: day.done, value2: day.reviewed, value3: day.sentBack })
    : t("memberBar.todayNone");
}

/** The same day in a few words, naming only what is not zero; empty when nothing happened. */
export function todayBrief(tally: MemberTally, agentId: string, today: string): string {
  const day = tallyOn(tally, agentId, today);
  const parts = [
    day.done > 0 && t("memberBar.briefDone", { value1: day.done }),
    day.reviewed > 0 && t("memberBar.briefReviewed", { value1: day.reviewed }),
    day.sentBack > 0 && t("memberBar.briefSentBack", { value1: day.sentBack }),
  ].filter(Boolean);
  return parts.length > 0 ? t("memberBar.brief", { value1: parts.join(" · ") }) : "";
}

/** Green and breathing while a member is busy, red when stuck; nothing otherwise (the words say the rest). */
const DOT: Partial<Record<Activity["kind"], string>> = {
  working: "bg-write keel-breathe",
  reviewing: "bg-write keel-breathe",
  reading: "bg-write keel-breathe",
  running: "bg-write keel-breathe",
  blocked: "bg-danger",
  error: "bg-danger",
};

/**
 * Who is on the project and what each is doing, pinned to the corner of the screen:
 * it stays the same size and in the same place however the canvas is moved.
 */
export function MemberBar({ members, onPick }: { members: AgentDescriptor[]; onPick: (agentId: string, activity: Activity) => void }) {
  const { items, running, queues } = useScene();
  const runs = useSociety((s) => s.runs);
  const tally = useSociety((s) => s.memberTally);
  const narrow = useNarrow();
  const [compactChoice, setCompactChoice] = useState<boolean | null>(() => {
    const saved = localStorage.getItem(COMPACT_KEY);
    return saved === null ? null : saved === "1";
  });
  const compact = compactChoice ?? narrow;
  const [showAll, setShowAll] = useState(false);
  const barRef = useRef<HTMLElement>(null);
  const [paneHeight, setPaneHeight] = useState(() => window.innerHeight);
  useLayoutEffect(() => {
    const pane = barRef.current?.closest(".react-flow");
    if (!pane) return;
    const observer = new ResizeObserver(([entry]) => setPaneHeight(entry!.contentRect.height));
    observer.observe(pane);
    return () => observer.disconnect();
  }, [members.length === 0]);
  if (members.length === 0) return null;

  const today = dayKey(Date.now());
  const title = (id: string) => items.get(id)?.title ?? id;
  const activities = new Map(members.map((agent) => [agent.id, activityOf(agent, items, running, runs)]));
  // Whoever is stuck comes first, so they are never folded away under "+N".
  const ordered = [...members].sort((a, b) => Number(activities.get(b.id)!.kind === "blocked") - Number(activities.get(a.id)!.kind === "blocked"));
  const shown = showAll ? ordered : ordered.slice(0, SHOWN);
  const hidden = members.length - shown.length;
  const toggleCompact = () => {
    const next = !compact;
    localStorage.setItem(COMPACT_KEY, next ? "1" : "0");
    setCompactChoice(next);
  };

  const rows = shown.map((agent) => {
    const activity = activities.get(agent.id)!;
    const stuck = activity.kind === "blocked";
    const queued = queues.get(agent.id) ?? 0;
    const status = `${statusText(activity, title)}${queued > 0 ? t("agentLayer.moreQueued", { value1: queued }) : ""}`;
    const stats = todayText(tally, agent.id, today);
    const brief = todayBrief(tally, agent.id, today);
    const name = nameOf(agent);
    const avatar = (
      <span
        className="relative grid size-7 shrink-0 place-items-center rounded-full border-2 bg-surface text-meta font-semibold text-ink"
        style={{ borderColor: agentColor(agent.id) }}
        aria-hidden="true"
      >
        {agentInitials(agent)}
        {DOT[activity.kind] && (
          <span className={`absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full border-2 border-surface ${DOT[activity.kind]}`} style={{ animationDelay: phaseFromId(agent.id, BREATHE_PERIOD) }} />
        )}
      </span>
    );
    return (
      <li key={agent.id}>
        <Tip side={compact ? "top" : "right"} content={<MemberTipContent name={name} status={status} today={stats} />}>
        <button
          type="button"
          data-member={agent.id}
          aria-label={t("memberBar.locate", { value1: name, value2: status, value3: stats })}
          onClick={() => onPick(agent.id, activity)}
          className={`flex w-full items-center text-left focus-visible:outline-2 focus-visible:outline-intent ${
            stuck ? "bg-danger-soft ring-1 ring-danger/40 hover:bg-danger-soft/70" : "hover:bg-ink/[0.04]"
          } ${compact ? "rounded-full p-1" : "gap-2.5 rounded-[8px] px-2 py-1.5"}`}
        >
          {avatar}
          {!compact && (
            <span className="min-w-0 flex-1">
              <span className="block truncate text-body leading-tight font-medium text-ink">{name}</span>
              <span className={`line-clamp-2 text-label leading-snug ${stuck ? "font-medium text-danger" : "text-ink-2"}`}>{status}</span>
              {brief && <span data-member-today className="mt-0.5 block truncate text-meta leading-tight text-ink-3">{brief}</span>}
            </span>
          )}
        </button>
        </Tip>
      </li>
    );
  });

  return (
    <Panel position="bottom-left" className="!m-3">
      <section
        ref={barRef}
        data-member-bar
        aria-label={t("listView.members")}
        // Measured from the canvas, not the window: when the activity log opens the bar gets
        // shorter instead of climbing over the zoom buttons in the top left corner.
        style={compact ? undefined : { maxHeight: Math.max(120, paneHeight - ZOOM_BUTTONS_ROOM) }}
        className={`panel flex shadow-[var(--shadow-float)] ${compact ? "max-w-[calc(100vw-24px)] flex-row items-center rounded-full px-1 py-1" : "w-[264px] flex-col p-1.5"}`}
      >
        <div className={`flex items-center ${compact ? "order-last" : "px-2 pt-0.5 pb-1"}`}>
          {!compact && <h2 className="flex-1 text-label font-medium text-ink-3">{t("listView.members")}</h2>}
          <Tip content={compact ? t("memberBar.showDetails") : t("memberBar.showAvatarsOnly")}>
            <button
              type="button"
              className="btn btn-quiet btn-icon btn-sm"
              aria-label={compact ? t("memberBar.showDetails") : t("memberBar.showAvatarsOnly")}
              aria-expanded={!compact}
              onClick={toggleCompact}
            >
              {compact ? <PanelLeftOpen size={15} strokeWidth={1.75} aria-hidden="true" /> : <PanelLeftClose size={15} strokeWidth={1.75} aria-hidden="true" />}
            </button>
          </Tip>
        </div>
        <ul className={`min-h-0 overscroll-contain ${compact ? "flex min-w-0 items-center gap-0.5 overflow-x-auto" : "flex flex-col overflow-y-auto"}`}>
          {rows}
          {(hidden > 0 || showAll) && members.length > SHOWN && (
            <li>
              <button
                type="button"
                className={`rounded-full text-label font-medium text-ink-2 hover:bg-ink/5 hover:text-ink ${compact ? "grid size-9 place-items-center" : "w-full px-2 py-1.5 text-left"}`}
                aria-label={showAll ? t("secretaryDock.collapse") : t("memberBar.showMore", { value1: hidden })}
                onClick={() => setShowAll((v) => !v)}
              >
                {showAll ? t("secretaryDock.collapse") : `+${hidden}`}
              </button>
            </li>
          )}
        </ul>
      </section>
    </Panel>
  );
}
