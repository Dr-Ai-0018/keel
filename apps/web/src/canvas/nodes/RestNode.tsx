import { t, useLanguage } from "../../lib/i18n";
import type { Node, NodeProps } from "@xyflow/react";
import { Coffee } from "lucide-react";
import { memo } from "react";

export type RestNodeType = Node<{ w: number; h: number }, "rest">;

/** Where members without a slice wait. Part of the ground, so the camera frames it too. */
function RestNodeImpl({ data }: NodeProps<RestNodeType>) {
  useLanguage();
  return (
    <div
      aria-hidden="true"
      className="pointer-events-none flex items-end justify-center rounded-full border border-dashed border-ink/[0.1] pb-1.5"
      style={{ width: data.w, height: data.h }}
    >
      <span className="flex items-center gap-1 text-label text-ink-3">
        <Coffee size={12} strokeWidth={1.75} />
        {t("restNode.idleMembers")}
      </span>
    </div>
  );
}

export const RestNode = memo(RestNodeImpl);
