import { memo } from "react";
import { BaseEdge, EdgeLabelRenderer, getBezierPath, type Edge, type EdgeProps } from "@xyflow/react";
import { formatNumber, t } from "../../lib/i18n";

export type RelationKind = "derives" | "supersedes" | "contests";

/**
 * primary: anchored on the intent or a version/decision chain; secondary: item-to-item derivation.
 * count: how many lines this one stands for (lines from the folded pile of finished cards).
 */
export type RelationEdgeType = Edge<
  { relation: RelationKind; tier: "primary" | "secondary"; emphasis: "rest" | "focus" | "dim"; count?: number },
  "relation"
>;

const STYLE: Record<RelationKind, { stroke: string; dash?: string; width: number }> = {
  derives: { stroke: "var(--color-line-strong)", width: 1.25 },
  supersedes: { stroke: "var(--color-ink-3)", dash: "5 5", width: 1.25 },
  contests: { stroke: "var(--color-attention-line)", dash: "6 5", width: 1.5 },
};

function RelationEdgeImpl({ id, data, markerEnd, ...position }: EdgeProps<RelationEdgeType>) {
  const [path, labelX, labelY] = getBezierPath({ ...position, curvature: 0.32 });
  const style = STYLE[data?.relation ?? "derives"];
  const emphasis = data?.emphasis ?? "rest";
  // Faint at rest so the cards read first; hovering or opening a card brings out its own lines.
  const opacity = emphasis === "focus" ? 1 : emphasis === "dim" ? 0.12 : data?.tier === "secondary" ? 0.22 : 0.5;
  const stroke = emphasis === "focus" && data?.relation === "derives" ? "var(--color-intent)" : style.stroke;
  const count = data?.count ?? 1;
  return (
    <>
      <BaseEdge
        id={id}
        path={path}
        markerEnd={markerEnd}
        style={{
          stroke,
          strokeWidth: style.width + (count > 1 ? 0.75 : 0),
          strokeDasharray: style.dash,
          opacity,
          transition: "opacity 160ms ease, stroke 160ms ease",
        }}
        interactionWidth={0}
      />
      {/* The count only shows on the lines of the card in focus, so it is clear whose lines they are. */}
      {count > 1 && emphasis === "focus" && (
        <EdgeLabelRenderer>
          <span
            className="pointer-events-none absolute rounded-full border border-line bg-surface px-1.5 text-meta leading-4 text-ink-2 tabular-nums"
            style={{ transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)`, }}
          >
            {t("relationEdge.lines", { value1: formatNumber(count) })}
          </span>
        </EdgeLabelRenderer>
      )}
    </>
  );
}

export const RelationEdge = memo(RelationEdgeImpl);
