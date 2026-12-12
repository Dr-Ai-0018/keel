import type { Node,NodeProps } from "@xyflow/react";
import { memo } from "react";
import { formatNumber } from "../../lib/i18n";
import type { ZoneKey } from "../../lib/labels";
import { useScene } from "../scene";
import { ZONE_ICON } from "./parts";

export type TerritoryNodeType = Node<{ zone: Exclude<ZoneKey, "intent">; label: string; w: number; h: number; count: number }, "territory">;

/** A labelled patch of shared ground. Purely spatial; it holds no data of its own. */
function TerritoryNodeImpl({ data }: NodeProps<TerritoryNodeType>) {
  const { level } = useScene();
  const Icon = ZONE_ICON[data.zone];
  return (
    <div
      aria-hidden="true"
      className="pointer-events-none rounded-[22px] border border-dashed border-ink/[0.09] bg-ink/[0.018]"
      style={{ width: data.w, height: data.h }}
    >
      <div
        className={`flex items-center gap-1.5 px-5 pt-4 text-ink-3 ${level === "overview" ? "text-title" : "text-body"}`}
      >
        <Icon size={level === "overview" ? 22 : 15} strokeWidth={1.6} />
        <span className="font-medium">{data.label}</span>
        {data.count > 0 && <span className="font-normal text-ink-3/80 tabular-nums">{formatNumber(data.count)}</span>}
      </div>
    </div>
  );
}

export const TerritoryNode = memo(TerritoryNodeImpl);
