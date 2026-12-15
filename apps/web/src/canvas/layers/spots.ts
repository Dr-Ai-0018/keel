import type { AgentDescriptor, BoardItem } from "@keel/shared";
import type { AgentRun } from "../../store/society";
import type { LedgerRun } from "../../store/loop-runs";
import { restSpot } from "../layout";

export type Rect = { x: number; y: number; w: number; h: number };
export type Spot = { x: number; y: number; mode: "owner" | "visiting" | "reviewing" | "resting"; sliceId: string | null };

/** From a card's bottom-right corner to the centre of its holder's token: the card's padding plus half the token. */
const OWNER_INSET = 26;

const MEMBER_ORDER = ["codex-member", "claude-member", "agy-member", "grok-member", "dsh-member", "pi-member"];

export function membersOf(agents: AgentDescriptor[]): AgentDescriptor[] {
  return agents
    .filter((agent) => agent.role !== "secretary" && !agent.retired)
    .sort((a, b) => {
      const ia = MEMBER_ORDER.indexOf(a.id);
      const ib = MEMBER_ORDER.indexOf(b.id);
      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || a.id.localeCompare(b.id);
    });
}

/**
 * Where each member stands on the shared ground:
 * beside the card it is running on right now (its own, or one it reviews or reads),
 * else on the card it holds, else in the rest area beside the goal.
 */
export function computeSpots(
  members: AgentDescriptor[],
  items: Map<string, BoardItem>,
  running: Record<string, AgentRun>,
  rectOf: (id: string) => Rect | null,
  runs: Record<string, LedgerRun> = {},
): Map<string, Spot> {
  const spots = new Map<string, Spot>();
  const owned = new Map<string, string>();
  for (const item of items.values()) {
    if (item.owner && item.status === "active") owned.set(item.owner, item.id);
  }
  const visitorsPerSlice = new Map<string, number>();
  const resting: AgentDescriptor[] = [];
  members.forEach((agent) => {
    const ownId = owned.get(agent.id);
    const run = running[agent.id];
    const runSlice = run?.sliceId ?? null;
    const visitRect = runSlice && runSlice !== ownId ? rectOf(runSlice) : null;
    if (runSlice && visitRect) {
      const n = visitorsPerSlice.get(runSlice) ?? 0;
      visitorsPerSlice.set(runSlice, n + 1);
      const reviewing = runs[run!.runId]?.purpose === "review";
      spots.set(agent.id, {
        x: visitRect.x + visitRect.w - 46 - n * 40,
        y: visitRect.y + 2,
        mode: reviewing ? "reviewing" : "visiting",
        sliceId: runSlice,
      });
      return;
    }
    const ownRect = ownId ? rectOf(ownId) : null;
    if (ownId && ownRect) {
      // Inside the card's bottom row, at its right end (see the owner row on the card).
      spots.set(agent.id, { x: ownRect.x + ownRect.w - OWNER_INSET, y: ownRect.y + ownRect.h - OWNER_INSET, mode: "owner", sliceId: ownId });
      return;
    }
    resting.push(agent);
  });
  // Those resting close up, so nobody leaves a hole when they go to work.
  resting.forEach((agent, index) => {
    spots.set(agent.id, { ...restSpot(index, resting.length, members.length), mode: "resting", sliceId: null });
  });
  return spots;
}
