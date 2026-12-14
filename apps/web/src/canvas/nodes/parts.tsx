import { Handle, Position } from "@xyflow/react";
import { Compass, GitFork, Lightbulb, ListTodo, Package, Vote, type LucideIcon } from "lucide-react";
import type { ZoneKey } from "../../lib/labels";
import { phaseFromPlace } from "../../lib/phase";

export const ZONE_ICON: Record<ZoneKey, LucideIcon> = {
  intent: Compass,
  tasks: ListTodo,
  artifacts: Package,
  ideas: Lightbulb,
  proposals: Vote,
  divergences: GitFork,
};

export type Side = "left" | "right" | "top" | "bottom";
const SIDES: Array<[Side, Position]> = [
  ["left", Position.Left],
  ["right", Position.Right],
  ["top", Position.Top],
  ["bottom", Position.Bottom],
];

/** Invisible handles on all four sides; edges pick the pair facing each other. */
export function SideHandles() {
  return (
    <>
      {SIDES.map(([side, position]) => (
        <Handle key={`s-${side}`} id={`s-${side}`} type="source" position={position} isConnectable={false} />
      ))}
      {SIDES.map(([side, position]) => (
        <Handle key={`t-${side}`} id={`t-${side}`} type="target" position={position} isConnectable={false} />
      ))}
    </>
  );
}

export { Chip, type ChipTone } from "../../ui/Chip";

/** A thin still outline around a card that waits on you; only cards someone is working on move. */
export function Beacon({ tone = "attention" }: { tone?: "attention" | "danger" }) {
  const color = tone === "danger" ? "border-danger/60" : "border-attention";
  return <span aria-hidden="true" data-waiting="" className={`pointer-events-none absolute -inset-[3px] rounded-[calc(var(--radius-card)+3px)] border ${color}`} />;
}

const WORK_PERIOD = 4.2;

/**
 * A soft glow that breathes around a card a member is working on right now. The phase comes from
 * where the card sits, so several live cards light up one after another instead of all at once.
 */
export function WorkGlow({ x, y }: { x: number; y: number }) {
  return (
    <span
      aria-hidden="true"
      data-working=""
      className="keel-work pointer-events-none absolute -inset-[3px] rounded-[calc(var(--radius-card)+3px)]"
      style={{ animationDelay: phaseFromPlace(x, y, WORK_PERIOD) }}
    />
  );
}
