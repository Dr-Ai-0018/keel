import type { Node, NodeProps } from "@xyflow/react";
import { CheckCheck, ChevronDown, ChevronUp } from "lucide-react";
import { memo } from "react";
import { formatNumber, t, useLanguage } from "../../lib/i18n";
import { NODE_H, NODE_W } from "../layout";
import { SideHandles } from "./parts";

export type DoneStackNodeType = Node<{ count: number; open: boolean; onToggle: () => void }, "doneStack">;

/** Finished tasks folded into one pile, so the cards still in play sit nearest the goal. */
function DoneStackNodeImpl({ data }: NodeProps<DoneStackNodeType>) {
  useLanguage();
  const { count, open, onToggle } = data;
  return (
    <div className="relative" style={{ width: NODE_W, height: NODE_H }}>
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
        className={`nodrag relative flex h-full w-full flex-col justify-center gap-1 rounded-[var(--radius-card)] border px-3 text-left transition-colors hover:border-line-strong focus-visible:outline-2 focus-visible:outline-intent ${
          open ? "border-dashed border-line-strong bg-transparent" : "border-line bg-surface shadow-[var(--shadow-card)]"
        }`}
      >
        <span className="flex items-center gap-1.5 text-label text-decision">
          <CheckCheck size={14} strokeWidth={2} aria-hidden="true" />
          {t("doneStack.count", { value1: formatNumber(count) })}
        </span>
        <span className="flex items-center gap-1 text-body text-ink-2">
          {open ? t("doneStack.fold") : t("doneStack.open")}
          {open ? <ChevronUp size={14} strokeWidth={1.75} aria-hidden="true" /> : <ChevronDown size={14} strokeWidth={1.75} aria-hidden="true" />}
        </span>
      </button>
    </div>
  );
}

export const DoneStackNode = memo(DoneStackNodeImpl);
