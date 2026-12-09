import { memo } from "react";
import { BaseEdge, getBezierPath, type Edge, type EdgeProps } from "@xyflow/react";

export type RelationKind = "derives" | "supersedes" | "contests";

/** primary: anchored on the intent or a version/decision chain; secondary: item-to-item derivation. */
export type RelationEdgeType = Edge<{ relation: RelationKind; tier: "primary" | "secondary"; emphasis: "rest" | "focus" | "dim" }, "relation">;

const STYLE: Record<RelationKind, { stroke: string; dash?: string; width: number }> = {
  derives: { stroke: "var(--color-line-strong)", width: 1.25 },
  supersedes: { stroke: "var(--color-ink-3)", dash: "5 5", width: 1.25 },
  contests: { stroke: "var(--color-attention-line)", dash: "6 5", width: 1.5 },
};

function RelationEdgeImpl({ id, data, markerEnd, ...position }: EdgeProps<RelationEdgeType>) {
  const [path] = getBezierPath({ ...position, curvature: 0.32 });
  const style = STYLE[data?.relation ?? "derives"];
  const emphasis = data?.emphasis ?? "rest";
  const opacity = emphasis === "focus" ? 1 : emphasis === "dim" ? 0.18 : data?.tier === "secondary" ? 0.42 : 0.9;
  const stroke = emphasis === "focus" && data?.relation === "derives" ? "var(--color-ink-2)" : style.stroke;
  return (
    <BaseEdge
      id={id}
      path={path}
      markerEnd={markerEnd}
      style={{
        stroke,
        strokeWidth: emphasis === "focus" ? style.width + 0.5 : style.width,
        strokeDasharray: style.dash,
        opacity,
        transition: "opacity 160ms ease, stroke 160ms ease",
      }}
      interactionWidth={0}
    />
  );
}

export const RelationEdge = memo(RelationEdgeImpl);
