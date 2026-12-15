import type { AgentDescriptor, BoardItem } from "@keel/shared";
import type { AgentRun } from "../../store/society";
import type { LedgerRun } from "../../store/loop-runs";
import { restSpot } from "../layout";

export type Rect = { x: number; y: number; w: number; h: number };
export type Spot = {
  x: number;
  y: number;
  mode: "owner" | "visiting" | "reviewing" | "resting";
  sliceId: string | null;
  /** On a card: the card, and the place in its row of members counted from the right (the holder first). */
  card?: Rect;
  seat?: number;
  /** The card keeps no room for members (a decision, a goal): they stand in the open just right of it. */
  beside?: boolean;
};

/** From a card's bottom-right corner to the centre of the first token in its bottom row: the card's padding plus half a token. */
export const SEAT_INSET = 26;
/** From one token in a card's bottom row to the next. */
export const SEAT_STEP = 40;

/** A member's token across, in canvas units, and the least it shows on screen however far out. */
export const TOKEN_SIZE = 36;
export const TOKEN_MIN_PX = 24;
/**
 * Zoomed far out, a token on a card stands at the right end of the title line instead, below the
 * status, and hangs a little into the gap under the card. Past this size it would reach the next card.
 */
export const SEAT_MAX = 80;
/** Between two tokens side by side on a card zoomed far out. */
export const SEAT_GAP = 4;
/** From a card's right edge to the first token standing beside it. */
export const BESIDE_GAP = 10;
/** Zoomed far out, at most this many tokens stand beside a title; any more would leave no title to read. */
export const FAR_SEATS = 2;

/** A seated token's size in canvas units, zoomed far out. */
export function farSeatSize(zoom: number): number {
  return Math.min(SEAT_MAX, Math.max(TOKEN_SIZE, TOKEN_MIN_PX / zoom));
}

/** Where the token in a given place of a card's bottom row stands (see the owner row on the card). */
function seatAt(rect: Rect, seat: number): { x: number; y: number } {
  return { x: rect.x + rect.w - SEAT_INSET - seat * SEAT_STEP, y: rect.y + rect.h - SEAT_INSET };
}

/** Where the token in a given place stands beside a card, counted from the card outwards. */
export function besideAt(rect: Rect, seat: number, size: number = TOKEN_SIZE): { x: number; y: number } {
  return { x: rect.x + rect.w + BESIDE_GAP + size / 2 + seat * (size + SEAT_GAP), y: rect.y + size / 2 };
}

/** How many members sit on each card: its holder when at it, and whoever is running on it. */
export function seatsByCard(spots: Map<string, Spot>): Map<string, number> {
  const seats = new Map<string, number>();
  for (const spot of spots.values()) if (spot.sliceId && spot.mode !== "resting") seats.set(spot.sliceId, (seats.get(spot.sliceId) ?? 0) + 1);
  return seats;
}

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
  const resting: AgentDescriptor[] = [];
  // Who sits on which card: the holder takes the right end of the card's bottom row, visitors line up to its left.
  const onCard = new Map<string, Array<{ agent: AgentDescriptor; mode: Spot["mode"] }>>();
  const sit = (cardId: string, agent: AgentDescriptor, mode: Spot["mode"]) => {
    const row = onCard.get(cardId) ?? [];
    if (mode === "owner") row.unshift({ agent, mode });
    else row.push({ agent, mode });
    onCard.set(cardId, row);
  };
  members.forEach((agent) => {
    const ownId = owned.get(agent.id);
    const run = running[agent.id];
    const runSlice = run?.sliceId ?? null;
    if (runSlice && runSlice !== ownId && rectOf(runSlice)) {
      sit(runSlice, agent, runs[run!.runId]?.purpose === "review" ? "reviewing" : "visiting");
      return;
    }
    if (ownId && rectOf(ownId)) {
      sit(ownId, agent, "owner");
      return;
    }
    resting.push(agent);
  });
  for (const [cardId, row] of onCard) {
    const rect = rectOf(cardId)!;
    const zone = items.get(cardId)?.zone;
    const beside = zone === "divergences" || zone === "intent";
    row.forEach(({ agent, mode }, seat) => spots.set(agent.id, { ...(beside ? besideAt(rect, seat) : seatAt(rect, seat)), mode, sliceId: cardId, card: rect, seat, beside }));
  }
  // Those resting close up, so nobody leaves a hole when they go to work.
  resting.forEach((agent, index) => {
    spots.set(agent.id, { ...restSpot(index, resting.length, members.length), mode: "resting", sliceId: null });
  });
  return spots;
}
