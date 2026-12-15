import { t } from "../../lib/i18n";
import type { Node, NodeProps } from "@xyflow/react";
import { Lock } from "lucide-react";
import { memo, useRef } from "react";
import { actorName, kindLabel, zoneOf } from "../../lib/labels";
import { Tip } from "../../app/Tip";
import { SelfClaimMark } from "../../loop/AutonomyPanel";
import { cardStatus } from "../../loop/status";
import { NODE_H, NODE_W } from "../layout";
import { useFit } from "./fit";
import { useScene, type NodeData } from "../scene";
import { Beacon, Chip, SideHandles, WorkGlow, ZONE_ICON } from "./parts";
import { FileBubbles } from "./FileBubbles";
import { FAR_SEATS, SEAT_GAP, SEAT_INSET, SEAT_STEP } from "../layers/spots";

export type ItemNodeType = Node<NodeData, "item">;

type Cut = "byline" | "summary" | "note" | "files" | "title" | "gap";
const SUMMARY_CLAMP = ["", "line-clamp-1", "line-clamp-2", "line-clamp-3", "line-clamp-4"];

function ProposalSupport({ payload }: { payload: Record<string, unknown> }) {
  const support = Array.isArray(payload.support) ? payload.support.length : 0;
  const electorate = typeof payload.electorate === "number" ? payload.electorate : 0;
  if (!electorate) return null;
  const pct = Math.min(100, Math.round((support / electorate) * 100));
  return (
    <div className="mt-2 flex items-center gap-2 text-label text-ink-2">
      <div className="h-1 flex-1 overflow-hidden rounded-full bg-ink/[0.07]" aria-hidden="true">
        <div className="h-full rounded-full bg-ink-2" style={{ width: `${pct}%` }} />
      </div>
      <span className="tabular-nums">
        {support}/{electorate} {t("itemNode.approvals")}</span>
      <span className="text-ink-3">{t("itemNode.readyForYourReviewAfterAMajorityApproves")}</span>
    </div>
  );
}

function ItemNodeImpl({ data, selected, positionAbsoluteX, positionAbsoluteY }: NodeProps<ItemNodeType>) {
  const { item } = data;
  const { level, attention, needs, stages, blockedReasons, agentsById, latestRuns, seats } = useScene();
  const held = Boolean(item.owner) && item.status === "active";
  const seated = seats.get(item.id) ?? 0;
  const memberRow = level !== "overview" && (held || seated > 0);
  const zone = zoneOf(item);
  const Icon = ZONE_ICON[zone];
  const latestRun = latestRuns.get(item.id);
  const chip = cardStatus(item, latestRun);
  const working = latestRun?.state === "running";
  const briefing = attention.get(item.id);
  const waitingOnYou = needs.get(item.id);
  const faded = item.status === "superseded" || item.status === "archived";
  // Stuck cards stand out at every zoom: red frame, pale red ground, and why.
  const reason = blockedReasons.get(item.id);
  const stuck = reason !== undefined;

  // Zoomed in, a card stays within its place in the grid so it never runs into the next one.
  // What gives way first: the byline, then summary lines, the assistant's note, the files, the
  // title's second line, and last the gap above the members. The status, the stuck reason and
  // the holder always show in full; the details panel has the rest.
  const cardRef = useRef<HTMLDivElement>(null);
  const summaryMax = level === "detail" ? 4 : 2;
  const cuts: Cut[] = level === "overview" ? [] : [...(level === "detail" ? (["byline"] as const) : []), ...Array<Cut>(summaryMax).fill("summary"), "note", "files", "title", "gap"];
  const content = `${level}|${seated}|${reason}|${briefing?.headline}|${chip?.text}|${JSON.stringify(item)}`;
  const cut = cuts.slice(0, useFit(cardRef, NODE_H, cuts.length, content));
  const summaryLines = summaryMax - cut.filter((c) => c === "summary").length;

  // An earlier goal is history: one line to open it, not half a card hanging under the goal.
  if (item.zone === "intent") {
    return (
      <div
        className={`keel-node relative flex h-10 items-center gap-1.5 rounded-[var(--radius-card)] border border-dashed border-line-strong bg-surface-muted px-3 text-label text-ink-2 ${selected ? "keel-selected" : ""}`}
        style={{ width: NODE_W }}
      >
        <SideHandles />
        <Icon size={13} strokeWidth={1.75} className="shrink-0 text-ink-3" aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate">{item.title}</span>
        {chip && <Chip tone={chip.tone}>{chip.text}</Chip>}
      </div>
    );
  }

  return (
    <div
      ref={cardRef}
      className={`keel-node relative rounded-[var(--radius-card)] border px-3 pt-2.5 pb-3 transition-[border-color,box-shadow] duration-150 ${
        stuck
          ? "border-2 border-danger bg-danger-soft shadow-[var(--shadow-card)]"
          : faded
            ? "border-dashed border-line-strong bg-surface-muted"
            : "border-line bg-surface shadow-[var(--shadow-card)]"
      } ${selected ? "keel-selected" : ""}`}
      style={{ width: NODE_W }}
      data-stage={stages.get(item.id)}
    >
      {working && !faded && <WorkGlow x={positionAbsoluteX} y={positionAbsoluteY} />}
      {waitingOnYou && <Beacon tone={waitingOnYou} />}
      <SideHandles />
      <div className="flex flex-wrap items-center gap-1.5 text-label text-ink-3">
        <Icon size={13} strokeWidth={1.75} aria-hidden="true" />
        <span>{kindLabel(item)}</span>
        {item.owner && (
          <Tip content={t("itemNode.taskLocked")}>
            <Lock size={11} strokeWidth={2} className="text-ink-3" aria-label={t("itemNode.taskLocked")} />
          </Tip>
        )}
        <span className="ml-auto flex items-center gap-1">
          {item.zone === "tasks" && level !== "overview" && <SelfClaimMark item={item} compact />}
          {chip && (
            <span className="keel-key inline-flex">
              <Chip tone={chip.tone}>{chip.text}</Chip>
            </span>
          )}
        </span>
      </div>
      {/* Zoomed far out, the members on this card stand at the end of the title line, clear of the title and of any stuck reason. */}
      <div style={level === "overview" && seated > 0 ? { paddingRight: `calc(${Math.min(seated, FAR_SEATS)} * (var(--seat) + ${SEAT_GAP}px))` } : undefined}>
        <div className={`keel-title mt-1 ${cut.includes("title") ? "line-clamp-1" : "line-clamp-2"} text-heading leading-snug font-medium ${faded ? "text-ink-2" : "text-ink"}`}>
          {item.title}
        </div>
        {/* The reason keeps the same room clear, so a member standing at the bottom of a tall stuck card never covers it. */}
        {stuck && (
          <p className="keel-key mt-1.5 line-clamp-2 text-label leading-snug font-medium text-danger">
            {reason ? t("itemNode.stuckBecause", { value1: reason }) : t("itemNode.stuckNoReason")}
          </p>
        )}
      </div>
      {level !== "overview" && item.summary && summaryLines > 0 && (
        <p className={`mt-1 text-body leading-relaxed text-ink-2 ${SUMMARY_CLAMP[summaryLines]}`}>{item.summary}</p>
      )}
      {item.zone === "proposals" && level !== "overview" && <ProposalSupport payload={item.payload} />}
      {item.zone === "tasks" && level !== "overview" && !cut.includes("files") && <FileBubbles item={item} />}
      {level === "detail" && !cut.includes("byline") && (
        <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-0.5 border-t border-line pt-2 text-meta text-ink-3">
          <span>{t("itemNode.createdBy", { author: actorName(item.author, [...agentsById.values()]) })}</span>
          {item.filePath && <span className="w-full truncate font-mono text-meta">{item.filePath}</span>}
        </div>
      )}
      {briefing && !stuck && level !== "overview" && !cut.includes("note") && (
        <div className="mt-2 line-clamp-1 text-label text-ink-2">{t("itemNode.assistant")}{briefing.headline}</div>
      )}
      {/* Who holds it: the name here; the holder's token and any visitors' stand in the space kept on the right.
          Zoomed far out the row goes, and the tokens move up beside the title. */}
      {memberRow && (
        <div data-owner-row className={`${cut.includes("gap") ? "mt-0.5" : "mt-2"} flex h-7 items-center text-label text-ink-2`} style={{ paddingRight: SEAT_INSET + 10 + Math.max(0, seated - 1) * SEAT_STEP }}>
          {held && <span className="truncate">{actorName(item.owner!, [...agentsById.values()])}</span>}
        </div>
      )}
    </div>
  );
}

export const ItemNode = memo(ItemNodeImpl);
