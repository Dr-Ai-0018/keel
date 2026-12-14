import type { Rect } from "./spots";

type Pt = { x: number; y: number };

/** How far a member bends its way sideways, as a share of the distance; tried in this order. */
const BENDS = [0.16, -0.16, 0.32, -0.32, 0.5, -0.5];
const SAMPLES = 14;
const PAD = 14;

function inside(p: Pt, r: Rect, pad = PAD): boolean {
  return p.x > r.x - pad && p.x < r.x + r.w + pad && p.y > r.y - pad && p.y < r.y + r.h + pad;
}

const quad = (a: Pt, c: Pt, b: Pt, t: number): Pt => {
  const u = 1 - t;
  return { x: u * u * a.x + 2 * u * t * c.x + t * t * b.x, y: u * u * a.y + 2 * u * t * c.y + t * t * b.y };
};

/**
 * A walk from one spot to another: a gentle arc, bent to whichever side crosses the
 * fewest cards. The cards it starts or ends on do not count, it has to cross those.
 * Returns the point at progress t (0…1).
 */
export function arcBetween(from: Pt, to: Pt, cards: Rect[]): (t: number) => Pt {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const dist = Math.hypot(dx, dy);
  if (dist < 24) return (t) => ({ x: from.x + dx * t, y: from.y + dy * t });
  const nx = -dy / dist;
  const ny = dx / dist;
  const mid = { x: from.x + dx / 2, y: from.y + dy / 2 };
  const inWay = cards.filter((r) => !inside(from, r, 4) && !inside(to, r, 4));
  let best = { score: Infinity, c: mid };
  for (const bend of BENDS) {
    const c = { x: mid.x + nx * dist * bend, y: mid.y + ny * dist * bend };
    let hits = 0;
    for (let i = 1; i < SAMPLES; i++) {
      const p = quad(from, c, to, i / SAMPLES);
      if (inWay.some((r) => inside(p, r))) hits += 1;
    }
    // A wider bend is a longer walk: only worth it when it really clears more cards.
    const score = hits + Math.abs(bend) * 1.5;
    if (score < best.score) best = { score, c };
  }
  return (t) => quad(from, best.c, to, t);
}

/** Longer walks take longer, but never so long the member seems lost. */
export function walkSeconds(from: Pt, to: Pt): number {
  const dist = Math.hypot(to.x - from.x, to.y - from.y);
  return Math.min(2.2, Math.max(0.35, 0.45 + dist / 900));
}

/** Fast off the mark, slowing as it arrives. */
export const WALK_EASE = [0.22, 1, 0.36, 1] as const;

/** A fixed, per-member rhythm for idling, so nobody sways in step with anyone else. */
export function idleRhythm(id: string): { dx: number; dy: number; seconds: number; delay: number } {
  let h = 0;
  for (const ch of id) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  const r = (shift: number) => ((h >>> shift) % 1000) / 1000;
  return {
    dx: (r(0) < 0.5 ? -1 : 1) * (1.5 + r(3) * 1.5),
    dy: (r(7) < 0.5 ? -1 : 1) * (1 + r(11) * 1.5),
    seconds: 4.5 + r(15) * 3,
    delay: r(19) * 2,
  };
}
