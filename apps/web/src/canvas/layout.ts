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
const GAP_Y = 30;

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

/**
 * Deterministic placement: items are ordered by creation time per zone, so an
 * existing card never moves when a newer one appears. Manual positions win and
 * reserve their space.
 */
export function computeLayout(items: BoardItem[], manual: Positions): Positions {
  const result: Positions = {};
  const taken: Rect[] = [];
  const sorted = [...items].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));

  for (const item of sorted) {
    const pos = manual[item.id];
    if (pos) {
      const size = nodeSize(item);
      result[item.id] = pos;
      taken.push({ ...pos, w: size.w, h: size.h });
    }
  }

  let wakeIndex = 0;
  for (const item of sorted) {
    if (result[item.id]) continue;
    const size = nodeSize(item);
    if (item.zone === "intent") {
      if (item.status === "active") {
        result[item.id] = INTENT_POS;
        taken.push({ ...INTENT_POS, w: size.w, h: size.h });
      }
      continue;
    }
    const territory = TERRITORIES.find((t) => t.zone === zoneOf(item)) ?? TERRITORIES[0]!;
    for (const slot of territorySlots(territory, size.w, size.h)) {
      if (!taken.some((r) => overlaps(r, slot))) {
        result[item.id] = { x: slot.x, y: slot.y };
        taken.push(slot);
        break;
      }
    }
  }

  // Superseded intents: newest version nearest to the anchor.
  const wake = sorted.filter((item) => item.zone === "intent" && item.status !== "active" && !result[item.id]).reverse();
  for (const item of wake) {
    for (;;) {
      const slot = { x: WAKE_ORIGIN.x, y: WAKE_ORIGIN.y + wakeIndex * (NODE_H + GAP_Y), w: NODE_W, h: NODE_H };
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
