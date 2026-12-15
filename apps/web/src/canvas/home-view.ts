/** A rectangle: canvas units for cards, screen pixels (from the canvas's top left) for panels. */
export type Box = { x: number; y: number; w: number; h: number };

export interface HomeViewInput {
  /** Size of the canvas on screen. */
  width: number;
  height: number;
  /** Distance kept from each edge of the canvas. */
  margin: { top: number; right: number; bottom: number; left: number };
  /** Panels floating over the canvas, already widened by the gap to keep from them. */
  covers: Box[];
  zoom: readonly [min: number, max: number];
  /** Always in view: the goal, or the most pressing card without one. */
  first: Box;
  /** Wanted in view as well, most important first; each is kept only if it still fits. */
  wanted: Box[];
  /** Nice to have clear of the panels, after everything wanted; a higher weight counts more. */
  extra: Array<{ box: Box; weight: number }>;
  /** Every card, so that none is left cut in half at a side. */
  cards: Box[];
}

export interface HomeView {
  x: number;
  y: number;
  zoom: number;
  /** How many of `wanted` made it into view. */
  kept: number;
}

/** Steps tried between the largest zoom that fits and the floor. */
const ZOOM_STEP = 0.02;
/** Rounding slack, in pixels, so a card exactly touching a panel counts as clear. */
const SLACK = 0.5;

type Span = { x0: number; x1: number; y0: number; y1: number };

function bounds(boxes: Box[]): Box {
  const x0 = Math.min(...boxes.map((b) => b.x));
  const y0 = Math.min(...boxes.map((b) => b.y));
  const x1 = Math.max(...boxes.map((b) => b.x + b.w));
  const y1 = Math.max(...boxes.map((b) => b.y + b.h));
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/** The shifts (at a given zoom) that would put a card under a panel. */
function blocked(box: Box, cover: Box, zoom: number): Span {
  return {
    x0: cover.x - (box.x + box.w) * zoom,
    x1: cover.x + cover.w - box.x * zoom,
    y0: cover.y - (box.y + box.h) * zoom,
    y1: cover.y + cover.h - box.y * zoom,
  };
}

const inside = (s: Span, x: number, y: number) => x > s.x0 + SLACK && x < s.x1 - SLACK && y > s.y0 + SLACK && y < s.y1 - SLACK;

/**
 * The first view of the canvas: the largest zoom (never under the floor) and shift at which
 * `first` and as many of `wanted` as fit are on screen and clear of every panel. Panels are
 * kept clear of by their own rectangle, so the room beside and under a panel is still used.
 * Among the shifts that work, the one leaving the most of `extra` clear wins, then the one
 * cutting the fewest cards at a side, then the one nearest the middle.
 */
export function homeView(input: HomeViewInput): HomeView {
  const { width, height, margin, covers, cards } = input;
  const [minZoom, maxZoom] = input.zoom;
  const roomW = Math.max(1, width - margin.left - margin.right);
  const roomH = Math.max(1, height - margin.top - margin.bottom);

  /** Shifts that keep every box on screen at this zoom, and the one centring them. */
  const range = (boxes: Box[], zoom: number) => {
    const f = bounds(boxes);
    const x = [margin.left - f.x * zoom, width - margin.right - (f.x + f.w) * zoom] as const;
    const y = [margin.top - f.y * zoom, height - margin.bottom - (f.y + f.h) * zoom] as const;
    return { x, y, mid: { x: (x[0] + x[1]) / 2, y: (y[0] + y[1]) / 2 } };
  };

  /** Shifts worth trying: the middle, the ends of the range, and every edge of a blocked span. */
  const candidates = (r: ReturnType<typeof range>, spans: Span[]) => {
    const xs = new Set([r.mid.x, r.x[0], r.x[1]]);
    const ys = new Set([r.mid.y, r.y[0], r.y[1]]);
    for (const s of spans) {
      for (const v of [s.x0, s.x1]) if (v >= r.x[0] && v <= r.x[1]) xs.add(v);
      for (const v of [s.y0, s.y1]) if (v >= r.y[0] && v <= r.y[1]) ys.add(v);
    }
    const out: Array<{ x: number; y: number; d: number }> = [];
    for (const x of xs) for (const y of ys) out.push({ x, y, d: Math.hypot(x - r.mid.x, y - r.mid.y) });
    return out.sort((a, b) => a.d - b.d);
  };

  const hardSpans = (boxes: Box[], zoom: number) => boxes.flatMap((b) => covers.map((c) => blocked(b, c, zoom)));

  /** The shift nearest the middle at which all boxes are clear, if any. */
  const spot = (boxes: Box[], zoom: number) => {
    const r = range(boxes, zoom);
    if (r.x[0] > r.x[1] + SLACK || r.y[0] > r.y[1] + SLACK) return null;
    const spans = hardSpans(boxes, zoom);
    return candidates(r, spans).find((c) => !spans.some((s) => inside(s, c.x, c.y))) ?? null;
  };

  /** The largest zoom, no larger than `ceiling`, at which the boxes fit clear of the panels. */
  const fit = (boxes: Box[], ceiling: number) => {
    const f = bounds(boxes);
    const top = Math.min(ceiling, maxZoom, roomW / f.w, roomH / f.h);
    for (let zoom = top; zoom >= minZoom - 1e-9; zoom -= ZOOM_STEP) {
      if (spot(boxes, zoom)) return zoom;
    }
    // The last step may skip the floor itself.
    return top >= minZoom && spot(boxes, minZoom) ? minZoom : null;
  };

  let kept: Box[] = [input.first];
  let zoom = fit(kept, maxZoom);
  let count = 0;
  if (zoom === null) {
    // Even the goal alone cannot clear the panels: show its top left corner at the floor zoom.
    const f = input.first;
    const z = Math.max(minZoom, Math.min(maxZoom, roomW / f.w, roomH / f.h));
    const x = f.w * z <= roomW ? margin.left + (roomW - f.w * z) / 2 - f.x * z : margin.left - f.x * z;
    const y = f.h * z <= roomH ? margin.top + (roomH - f.h * z) / 2 - f.y * z : margin.top - f.y * z;
    return { x, y, zoom: z, kept: 0 };
  }
  for (const box of input.wanted) {
    const next = [...kept, box];
    const z = fit(next, zoom);
    if (z === null) continue;
    kept = next;
    zoom = z;
    count += 1;
  }

  // At the chosen zoom, of all the shifts that keep the wanted cards clear, take the best.
  const r = range(kept, zoom);
  const spans = hardSpans(kept, zoom);
  const extraSpans = input.extra.map(({ box, weight }) => ({ box, weight, spans: covers.map((c) => blocked(box, c, zoom)) }));
  const visible = (b: Box, x: number, y: number) =>
    x + b.x * zoom >= -SLACK && x + (b.x + b.w) * zoom <= width + SLACK && y + b.y * zoom >= -SLACK && y + (b.y + b.h) * zoom <= height + SLACK;
  const cut = (x: number) =>
    cards.filter((b) => {
      const l = x + b.x * zoom;
      const rr = x + (b.x + b.w) * zoom;
      return (l < -SLACK && rr > SLACK) || (l < width - SLACK && rr > width + SLACK);
    }).length;
  let best: { x: number; y: number; score: number; cut: number } | null = null;
  for (const c of candidates(r, [...spans, ...extraSpans.flatMap((e) => e.spans)])) {
    if (spans.some((s) => inside(s, c.x, c.y))) continue;
    let score = 0;
    for (const e of extraSpans) if (visible(e.box, c.x, c.y) && !e.spans.some((s) => inside(s, c.x, c.y))) score += e.weight;
    if (best && score < best.score) continue;
    const cuts = cut(c.x);
    // Candidates come nearest the middle first, so a tie keeps the earlier one.
    if (!best || score > best.score || cuts < best.cut) best = { x: c.x, y: c.y, score, cut: cuts };
  }
  const at = best ?? r.mid;
  return { x: at.x, y: at.y, zoom, kept: count };
}
