import { memo } from "react";
import type { Node, NodeProps } from "@xyflow/react";
import { Lock } from "lucide-react";
import { OWNER_STATE_LABEL, ZONE_META, actorName, zoneOf } from "../../lib/labels";
import { NODE_W } from "../layout";
import { useScene, type NodeData } from "../scene";
import { Beacon, Chip, SideHandles, ZONE_ICON, type ChipTone } from "./parts";

export type ItemNodeType = Node<NodeData, "item">;

function statusChip(item: NodeData["item"]): { tone: ChipTone; text: string } | null {
  if (item.status === "superseded") return { tone: "muted", text: "已被替代" };
  if (item.status === "archived") return { tone: "muted", text: "已归档" };
  if (item.status === "resolved") return { tone: "decision", text: "已了结" };
  if (item.owner) return { tone: "write", text: OWNER_STATE_LABEL[item.ownerState] };
  if (item.ownerState === "done") return { tone: "decision", text: "已完成" };
  if (item.zone === "tasks") return { tone: "neutral", text: "待认领" };
  return null;
}

function ProposalSupport({ payload }: { payload: Record<string, unknown> }) {
  const support = Array.isArray(payload.support) ? payload.support.length : 0;
  const electorate = typeof payload.electorate === "number" ? payload.electorate : 0;
  if (!electorate) return null;
  const pct = Math.min(100, Math.round((support / electorate) * 100));
  return (
    <div className="mt-2 flex items-center gap-2 text-[12px] text-ink-2">
      <div className="h-1 flex-1 overflow-hidden rounded-full bg-ink/[0.07]" aria-hidden="true">
        <div className="h-full rounded-full bg-ink-2" style={{ width: `${pct}%` }} />
      </div>
      <span className="tabular-nums">
        {support}/{electorate} 支持
      </span>
      <span className="text-ink-3">过半后交你审议</span>
    </div>
  );
}

function ItemNodeImpl({ data, selected }: NodeProps<ItemNodeType>) {
  const { item } = data;
  const { level, attention, agentsById } = useScene();
  const zone = zoneOf(item);
  const Icon = ZONE_ICON[zone];
  const chip = statusChip(item);
  const briefing = attention.get(item.id);
  const faded = item.status === "superseded" || item.status === "archived";

  return (
    <div
      className={`keel-node relative rounded-[var(--radius-card)] border px-3 pt-2.5 pb-3 transition-[border-color,box-shadow] duration-150 ${
        faded ? "border-dashed border-line-strong bg-surface-muted" : "border-line bg-surface shadow-[var(--shadow-card)]"
      } ${selected ? "border-ink-3" : ""}`}
      style={{ width: NODE_W }}
    >
      {briefing && <Beacon tone={briefing.triggerKind === "task.blocked" ? "danger" : "attention"} />}
      <SideHandles />
      <div className="flex items-center gap-1.5 text-[12px] text-ink-3">
        <Icon size={13} strokeWidth={1.75} aria-hidden="true" />
        <span>{ZONE_META[zone].noun}</span>
        {item.owner && <Lock size={11} strokeWidth={2} className="text-write" aria-label="切片已锁定" />}
        <span className="ml-auto">{chip && <Chip tone={chip.tone}>{chip.text}</Chip>}</span>
      </div>
      <div className={`mt-1 line-clamp-2 text-[14.5px] leading-snug font-medium ${faded ? "text-ink-2" : "text-ink"}`}>
        {item.title}
      </div>
      {level !== "overview" && item.summary && (
        <p className={`mt-1 text-[12.5px] leading-relaxed text-ink-2 ${level === "detail" ? "line-clamp-4" : "line-clamp-2"}`}>
          {item.summary}
        </p>
      )}
      {item.zone === "proposals" && level !== "overview" && <ProposalSupport payload={item.payload} />}
      {level === "detail" && (
        <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-0.5 border-t border-line pt-2 text-[11.5px] text-ink-3">
          <span>由 {actorName(item.author, [...agentsById.values()])} 写下</span>
          {item.owner && <span>· {actorName(item.owner, [...agentsById.values()])} 持有</span>}
          {item.filePath && <span className="w-full truncate font-mono text-[11px]">{item.filePath}</span>}
        </div>
      )}
      {briefing && level !== "overview" && (
        <div className="mt-2 text-[12px] text-attention">秘书：{briefing.headline}</div>
      )}
    </div>
  );
}

export const ItemNode = memo(ItemNodeImpl);
