import { formatNumber, t } from "../../lib/i18n";
import type { Node, NodeProps } from "@xyflow/react";
import { Compass } from "lucide-react";
import { memo, useRef, type ReactNode } from "react";
import { useUi } from "../../app/ui";
import { actorName, relativeTime } from "../../lib/labels";
import { INTENT_W } from "../layout";
import { useScene, type NodeData } from "../scene";
import { SideHandles } from "./parts";

export type IntentNodeType = Node<NodeData, "intent">;

/** The human's original idea: the anchor every slice derives from. Never rewritten, only superseded. */
function IntentNodeImpl({ data, selected }: NodeProps<IntentNodeType>) {
  const { item } = data;
  const { items, level } = useScene();
  // Zoomed far out the description and byline are too small to read; leaving them out keeps
  // the card's height within what the layout leaves room for.
  const far = level === "overview";
  const versions = [...items.values()].filter((other) => other.zone === "intent").length;

  return (
    <div
      className={`keel-node relative rounded-[14px] border-[1.5px] border-intent bg-surface px-4 pt-3 pb-3.5 ${selected ? "keel-selected" : ""}`}
      style={{ width: INTENT_W, boxShadow: "var(--shadow-intent)" }}
    >
      <SideHandles />
      <div className="flex items-center gap-1.5 text-label font-medium text-intent">
        <Compass size={14} strokeWidth={2} aria-hidden="true" />
        <span>{t("intentNode.projectGoal")}</span>
        <span className="ml-auto font-normal text-ink-3 tabular-nums">v{formatNumber(versions)}</span>
      </div>
      <div className="keel-goal-title mt-1.5 text-title leading-snug font-semibold text-ink">{item.title}</div>
      {!far && item.summary && <p className="mt-1.5 line-clamp-3 text-body leading-relaxed text-ink-2">{item.summary}</p>}
      {!far && (
        <div className="mt-2.5 text-label text-ink-3">
          {t("intentNode.setBy", { author: actorName(item.author), time: relativeTime(item.createdAt) })}
        </div>
      )}
      <ProgressLine />
    </div>
  );
}

/** "Done 10/21 · in progress 6 · stuck 1"; the stuck count takes you to those cards. */
function ProgressLine() {
  const { progress } = useScene();
  const ui = useUi();
  const next = useRef(0);
  if (progress.total === 0) return null;
  // One card per click, round the list; with no card behind it (a budget report), the assistant has it.
  const visit = (ids: string[]) => (ids.length ? ui.focusItem(ids[next.current++ % ids.length]!) : ui.openAssistant());
  const link = (count: number, ids: string[], tone: string, text: string, label: string) =>
    count > 0 ? (
      <button type="button" className={`nodrag rounded-[4px] underline-offset-2 hover:underline ${tone}`} aria-label={label} onClick={() => visit(ids)}>
        {text}
      </button>
    ) : (
      <span>{text}</span>
    );
  // The dot stands in the slot just left of its part. The row is pulled left by one slot and
  // clipped, so the dot of whichever part starts a line, the first one included, is cut off.
  const part = (children: ReactNode) => (
    <span className="relative pl-3">
      <span aria-hidden="true" className="absolute left-0 w-3 text-center text-ink-3">·</span>
      {children}
    </span>
  );

  return (
    <div className="keel-key mt-2 overflow-x-clip border-t border-line pt-2 text-label text-ink-2 tabular-nums" aria-label={t("intentNode.progress")} role="group">
      <div className="-ml-3 flex flex-wrap items-center whitespace-nowrap">
      {part(t("intentNode.done", { value1: formatNumber(progress.done), value2: formatNumber(progress.total) }))}
      {part(t("intentNode.inProgress", { value1: formatNumber(progress.inProgress) }))}
      {part(
        link(
          progress.blocked.length,
          progress.blocked,
          "text-danger",
          t("intentNode.blocked", { value1: formatNumber(progress.blocked.length) }),
          t("intentNode.visitBlocked", { value1: progress.blocked.length }),
        ),
      )}
      {/* What waits on you is counted once, in "needs you" at the bottom right, not here as well. */}
      </div>
    </div>
  );
}

export const IntentNode = memo(IntentNodeImpl);
