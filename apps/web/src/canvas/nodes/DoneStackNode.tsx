import type { Node, NodeProps } from "@xyflow/react";
import { CheckCheck, ChevronDown, ChevronUp } from "lucide-react";
import { memo } from "react";
import { formatNumber, t, useLanguage } from "../../lib/i18n";
import { DONE_STACK_H, NODE_H, NODE_W } from "../layout";
import { SideHandles } from "./parts";

export type DoneStackNodeType = Node<{ count: number; open: boolean; onToggle: () => void }, "doneStack">;

/** Finished tasks folded into one pile, so the cards still in play sit nearest the goal. */
function DoneStackNodeImpl({ data }: NodeProps<DoneStackNodeType>) {
  useLanguage();
  const { count, open, onToggle } = data;
  return (
    // The pile keeps a card's slot but is drawn one line tall at its foot, nearest the cards in play.
    <div className="relative flex items-end" style={{ width: NODE_W, height: NODE_H }}>
      <div className="relative w-full" style={{ height: DONE_STACK_H }}>
      {/* Lines from the finished cards start here while they are folded away. */}
      <SideHandles />
      {!open && (
        <>
          <span aria-hidden="true" className="absolute inset-0 translate-x-2 translate-y-2 rounded-[var(--radius-card)] border border-line bg-surface-muted" />
          <span aria-hidden="true" className="absolute inset-0 translate-x-1 translate-y-1 rounded-[var(--radius-card)] border border-line bg-surface-muted" />
        </>
      )}
      <button
        type="button"
        aria-expanded={open}
        aria-label={open ? t("doneStack.foldLabel", { value1: count }) : t("doneStack.openLabel", { value1: count })}
        onClick={onToggle}
        className={`nodrag relative flex h-full w-full items-center gap-1.5 rounded-[var(--radius-card)] border px-3 text-left text-body transition-colors hover:border-line-strong focus-visible:outline-2 focus-visible:outline-intent ${
          open ? "border-dashed border-line-strong bg-transparent" : "border-line bg-surface shadow-[var(--shadow-card)]"
        }`}
      >
        <CheckCheck size={14} strokeWidth={2} className="shrink-0 text-write" aria-hidden="true" />
        <span className="font-medium text-ink">{t("doneStack.count", { value1: formatNumber(count) })}</span>
        <span className="text-ink-3">·</span>
        <span className="flex items-center gap-1 text-ink-2">
          {open ? t("doneStack.fold") : t("doneStack.open")}
          {open ? <ChevronUp size={14} strokeWidth={1.75} aria-hidden="true" /> : <ChevronDown size={14} strokeWidth={1.75} aria-hidden="true" />}
        </span>
      </button>
      </div>
    </div>
  );
}

export const DoneStackNode = memo(DoneStackNodeImpl);
