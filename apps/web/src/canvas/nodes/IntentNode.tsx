import { memo } from "react";
import type { Node, NodeProps } from "@xyflow/react";
import { Compass } from "lucide-react";
import { actorName, relativeTime } from "../../lib/labels";
import { INTENT_W } from "../layout";
import { useScene, type NodeData } from "../scene";
import { SideHandles } from "./parts";

export type IntentNodeType = Node<NodeData, "intent">;

/** The human's original idea: the anchor every slice derives from. Never rewritten, only superseded. */
function IntentNodeImpl({ data, selected }: NodeProps<IntentNodeType>) {
  const { item } = data;
  const { items } = useScene();
  const versions = [...items.values()].filter((other) => other.zone === "intent").length;

  return (
    <div
      className={`keel-node relative rounded-[14px] border-[1.5px] border-intent bg-surface px-4 pt-3 pb-3.5 ${
        selected ? "ring-4 ring-intent/10" : ""
      }`}
      style={{ width: INTENT_W, boxShadow: "0 0 0 6px rgb(67 56 202 / 0.06), var(--shadow-card)" }}
    >
      <SideHandles />
      <div className="flex items-center gap-1.5 text-[12px] font-medium text-intent">
        <Compass size={14} strokeWidth={2} aria-hidden="true" />
        <span>原始构想</span>
        <span className="font-normal text-intent/70">· 人类锚点</span>
        <span className="ml-auto font-normal text-ink-3 tabular-nums">v{versions}</span>
      </div>
      <div className="mt-1.5 text-[18px] leading-snug font-semibold text-ink">{item.title}</div>
      {item.summary && <p className="mt-1.5 line-clamp-3 text-[13px] leading-relaxed text-ink-2">{item.summary}</p>}
      <div className="mt-2.5 text-[12px] text-ink-3">
        {actorName(item.author)}设定 · {relativeTime(item.createdAt)}
      </div>
    </div>
  );
}

export const IntentNode = memo(IntentNodeImpl);
