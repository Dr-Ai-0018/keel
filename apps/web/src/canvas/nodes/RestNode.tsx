import { t, useLanguage } from "../../lib/i18n";
import type { Node, NodeProps } from "@xyflow/react";
import { Coffee } from "lucide-react";
import { memo, useMemo } from "react";
import { useSociety } from "../../store/society";
import { membersOf } from "../layers/spots";

export type RestNodeType = Node<{ w: number; h: number }, "rest">;

/** Where members without a slice wait. Part of the ground, so the camera frames it too. */
function RestNodeImpl({ data }: NodeProps<RestNodeType>) {
  useLanguage();
  const agents = useSociety((s) => s.agents);
  const items = useSociety((s) => s.items);
  const running = useSociety((s) => s.running);
  // Same rule as the member tokens: no card held and no run going means resting here.
  const anyoneResting = useMemo(() => {
    const holders = new Set<string>();
    for (const item of items.values()) if (item.owner && item.status === "active") holders.add(item.owner);
    return membersOf(agents).some((agent) => !holders.has(agent.id) && !running[agent.id]);
  }, [agents, items, running]);
  return (
    <div
      aria-hidden="true"
      className="pointer-events-none flex items-start justify-center"
      style={{ width: data.w, height: data.h }}
    >
      {anyoneResting && (
        <span className="flex items-center gap-1 text-label font-medium text-ink-2">
          <Coffee size={12} strokeWidth={1.75} />
          {t("restNode.idleMembers")}
        </span>
      )}
    </div>
  );
}

export const RestNode = memo(RestNodeImpl);
