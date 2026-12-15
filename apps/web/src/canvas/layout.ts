import { zoneOf } from "../lib/labels";
import type { BoardItem } from "@keel/shared";
import type { ZoneKey } from "../lib/labels";

/**
 * World layout. The active intent is the anchor at the origin; every zone is a
 * territory around it, and slots inside a territory are filled nearest-first so
 * the shared ground grows outward from the human's original idea.
 */
export const NODE_W = 236;
export const NODE_H = 112;
export const INTENT_W = 320;
export const INTENT_H = 156;
export const DIVERGENCE_W = 268;
const GAP_X = 28;
export const GAP_Y = 30;

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface Territory extends Rect {
  zone: Exclude<ZoneKey, "intent">;
  /** Which way rows extend when the territory fills up. */
  grow: "up" | "down";
}

export const INTENT_POS = { x: -INTENT_W / 2, y: -INTENT_H / 2 };

export const TERRITORIES: Territory[] = [
  { zone: "tasks", x: -1100, y: -560, w: 790, h: 420, grow: "up" },
  { zone: "artifacts", x: 310, y: -560, w: 790, h: 420, grow: "up" },
  { zone: "divergences", x: -(DIVERGENCE_W + 44) / 2, y: -560, w: DIVERGENCE_W + 44, h: 400, grow: "up" },
  { zone: "ideas", x: -1100, y: 190, w: 790, h: 380, grow: "down" },
  { zone: "proposals", x: 310, y: 190, w: 790, h: 380, grow: "down" },
];

/** Superseded intents trail below the anchor like a wake. */
const WAKE_ORIGIN = { x: -NODE_W / 2, y: INTENT_H / 2 + 56 };

const SEAT = 64;
const REST_H = 92;
/** Room between the goal card and the rest area. */
const REST_GAP = 60;

/**
 * Members without a card wait right beside the goal, on the side facing the tasks:
 * close enough to be in the first view, and a short walk to work.
 * Sized for every member, so it does not change shape as they come and go.
 */
export function restArea(members: number): Rect {
  const w = Math.max(1, members) * SEAT + 48;
  return { x: INTENT_POS.x - REST_GAP - w, y: -REST_H / 2, w, h: REST_H };
}

/** The seat of the index-th resting member: those resting sit side by side, centred, with no gaps. */
export function restSpot(index: number, resting: number, members: number): { x: number; y: number } {
  const area = restArea(members);
  return { x: area.x + area.w / 2 + (index - (resting - 1) / 2) * SEAT, y: area.y + 34 };
}

export function nodeSize(item: BoardItem): { w: number; h: number } {
  if (item.zone === "intent" && item.status === "active") return { w: INTENT_W, h: INTENT_H };
  if (item.zone === "divergences") return { w: DIVERGENCE_W, h: NODE_H + 24 };
  return { w: NODE_W, h: NODE_H };
}

function overlaps(a: Rect, b: Rect, pad = 12): boolean {
  return a.x < b.x + b.w + pad && a.x + a.w + pad > b.x && a.y < b.y + b.h + pad && a.y + a.h + pad > b.y;
}

/** Inner padding of a territory; the top leaves room for its label. */
export const TERRITORY_PAD = { top: 56, side: 22, bottom: 24 };

function* territorySlots(t: Territory, w: number, h: number): Generator<Rect> {
  const innerW = t.w - TERRITORY_PAD.side * 2;
  const cols = Math.max(1, Math.floor((innerW + GAP_X) / (w + GAP_X)));
  const usedW = cols * w + (cols - 1) * GAP_X;
  // hug the side facing the anchor
  const x0 = t.x + t.w / 2 < 0 ? t.x + t.w - TERRITORY_PAD.side - usedW : t.x + TERRITORY_PAD.side;
  const left = t.zone === "divergences" ? t.x + (t.w - usedW) / 2 : x0;
  const anchorRow = t.grow === "up" ? t.y + t.h - TERRITORY_PAD.bottom - h : t.y + TERRITORY_PAD.top;
  const step = t.grow === "up" ? -(h + GAP_Y) : h + GAP_Y;
  for (let row = 0; row < 40; row += 1) {
    const y = anchorRow + row * step;
    const slots: Rect[] = [];
    for (let col = 0; col < cols; col += 1) slots.push({ x: left + col * (w + GAP_X), y, w, h });
    // nearest to the anchor (origin) first within each row
    slots.sort((a, b) => Math.abs(a.x + a.w / 2) - Math.abs(b.x + b.w / 2));
    yield* slots;
  }
}

export type Positions = Record<string, { x: number; y: number }>;

const STORAGE_KEY = "keel.layout.v1";

export function loadManualPositions(): Positions {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? (JSON.parse(raw) as Positions) : {};
  } catch {
    return {};
  }
}

export function saveManualPositions(positions: Positions): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(positions));
  } catch {
    /* storage full or blocked: layout simply stays automatic */
  }
}

export function clearManualPositions(): void {
  localStorage.removeItem(STORAGE_KEY);
}

/** The pile finished tasks fold into; it takes one card's slot in the task area. */
export const DONE_STACK_ID = "done-stack";
/** How tall the pile is drawn: one line, at the foot of its slot. */
export const DONE_STACK_H = 44;

/** Rank of finished tasks: after every other kind of task. */
export const DONE_RANK = 9;

export function isDoneTask(item: BoardItem): boolean {
  return zoneOf(item) === "tasks" && item.status === "resolved";
}

export interface LayoutOptions {
  /** Order of tasks in their area; without it they keep creation order. */
  rank?: (item: BoardItem) => number;
  /** Done tasks fold into one pile instead of taking a slot each. */
  foldDone?: boolean;
  /** How much taller than planned the goal card is drawn; earlier goals start that much lower. */
  goalExtra?: number;
}

/**
 * How much taller the goal card can get when zoomed far out: its progress line and title are
 * scaled up to their limits, while its description and byline are left out (see IntentNode).
 * At the limits the title takes two lines and the progress line at most four (one per count,
 * each kept on one line); the card is then about 380 tall, so leave room for 400.
 */
export const OVERVIEW_GOAL_EXTRA = 190;

/**
 * Deterministic placement. Tasks are ordered by rank, then creation time, so a card
 * only moves when it changes rank (say, it gets stuck or is finished); other areas keep
 * creation order and never shift when a newer card appears. Manual positions win and
 * reserve their space; a finished task folds into the pile even if it was moved by hand.
 */
export function computeLayout(items: BoardItem[], manual: Positions, opts: LayoutOptions = {}): Positions {
  const result: Positions = {};
  const taken: Rect[] = [];
  const rankOf = (item: BoardItem) => (zoneOf(item) !== "tasks" ? 0 : isDoneTask(item) ? DONE_RANK : (opts.rank?.(item) ?? 0));
  const byAge = (a: BoardItem, b: BoardItem) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);
  const sorted = [...items].sort((a, b) => rankOf(a) - rankOf(b) || byAge(a, b));
  const folded = (item: BoardItem) => opts.foldDone === true && isDoneTask(item);
  const hasDone = items.some(isDoneTask);

  for (const item of sorted) {
    const pos = manual[item.id];
    if (pos && !folded(item)) {
      const size = nodeSize(item);
      result[item.id] = pos;
      taken.push({ ...pos, w: size.w, h: size.h });
    }
  }

  const place = (id: string, zone: ZoneKey, size: { w: number; h: number }) => {
    const territory = TERRITORIES.find((t) => t.zone === zone) ?? TERRITORIES[0]!;
    for (const slot of territorySlots(territory, size.w, size.h)) {
      if (!taken.some((r) => overlaps(r, slot))) {
        result[id] = { x: slot.x, y: slot.y };
        taken.push(slot);
        return;
      }
    }
  };

  let wakeIndex = 0;
  let stackPlaced = false;
  for (const item of sorted) {
    if (result[item.id] || folded(item)) continue;
    const size = nodeSize(item);
    if (item.zone === "intent") {
      if (item.status === "active") {
        result[item.id] = INTENT_POS;
        taken.push({ ...INTENT_POS, w: size.w, h: size.h });
      }
      continue;
    }
    // The pile comes right after the unfinished tasks; opened, the done ones follow it.
    if (hasDone && !stackPlaced && rankOf(item) >= DONE_RANK) {
      place(DONE_STACK_ID, "tasks", { w: NODE_W, h: NODE_H });
      stackPlaced = true;
    }
    place(item.id, zoneOf(item), size);
  }
  if (hasDone && !stackPlaced) place(DONE_STACK_ID, "tasks", { w: NODE_W, h: NODE_H });

  // Superseded intents: newest version nearest to the anchor.
  const wake = sorted.filter((item) => item.zone === "intent" && item.status !== "active" && !result[item.id]).reverse();
  for (const item of wake) {
    for (;;) {
      const slot = { x: WAKE_ORIGIN.x, y: WAKE_ORIGIN.y + (opts.goalExtra ?? 0) + wakeIndex * (NODE_H + GAP_Y), w: NODE_W, h: NODE_H };
      wakeIndex += 1;
      if (!taken.some((r) => overlaps(r, slot))) {
        result[item.id] = { x: slot.x, y: slot.y };
        taken.push(slot);
        break;
      }
    }
  }
  return result;
}
