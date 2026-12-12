import { t } from "../lib/i18n";
import { countDone, currentIndex, isFinished, type KeelNode } from "./model";

/**
 * Pure layout of the keel, drawn as a dragon's skeleton swimming toward its pearl.
 *
 * - The spine runs left → right: a thin tail at the original intent, a body that
 *   thickens stage by stage, the head at "now", and the goal ahead as the pearl.
 *   Milestones sit on the spine as capsules.
 * - Inside an open stage, every work direction is a vertebra with a dorsal spine
 *   swept back over the body; its height says how much work it holds. Its own tasks
 *   hang below on a belly rib as spurs, and a task with tasks of its own grows a finer
 *   rib off that rib — the same grammar one level down (fractal).
 * - Walked stages fold into a low ridge of small spines; stages ahead are bare spine.
 * - Side quests are claws: they reach down from the body and come back. Experiments
 *   grow from the task they came from and run under the body; only an experiment on
 *   "now" itself, with no source task, trails from the head as a whisker. Either way the
 *   end is an open ring while the experiment is going and a cross once it is abandoned.
 *
 * Coordinates: spine at y = 0; "up" is negative y.
 */

export type Side = 1 | -1; // 1 = above the spine
export type Tone = "spine-future" | "rib" | "rib-done" | "rib-plan" | "side" | "side-plan" | "experiment";

export interface LVertebra {
  key: string;
  node: KeelNode;
  x: number;
  y: number;
  depth: number;
  label?: { text: string; width: number; side: "left" | "right" | "below"; muted: boolean };
  /** A leaf rib's own node: its rib label already names it, so it stays out of the tab order. */
  self?: boolean;
  order: number;
}
export interface LPath {
  key: string;
  d: string;
  tone: Tone;
  depth: number;
  /** A bone is a filled, tapering shape; anything else is a stroked line. */
  bone?: boolean;
  /** The bone's centre line, drawn as a lit ridge along its face. */
  ridge?: string;
  /** Where it grows from, and its turn in the stage: bones grow out one after another. */
  origin: [number, number];
  order: number;
}
export interface LStage {
  key: string;
  node: KeelNode;
  x: number;
  width: number;
  done: number;
  total: number;
  when: "past" | "current" | "future";
  folded: boolean;
}
/** The name of a rib (or a side quest / experiment), at its tip. */
export interface LLane {
  key: string;
  node: KeelNode;
  x: number;
  y: number;
  depth: number;
  anchor: "above" | "below" | "right";
  order: number;
}
export interface LMarker {
  key: string;
  kind: "merge" | "cross" | "open" | "stage-end" | "joint";
  x: number;
  y: number;
  tone: "main" | "side" | "experiment";
  filled: boolean;
  /** Joint size: a rib's knuckle on the spine is bigger than a twig's on a rib. */
  r?: number;
}
export interface KeelLayout {
  /** The spine as a bone: solid (walked) up to solidTo, then dashed to the goal. */
  spine: { from: number; solidTo: number; to: number };
  /** Where the current stage starts: the camera frames from here. */
  now: number;
  /** Where the head sits: the back of the skull, on the spine. */
  head: number;
  goal: { x: number; y: number };
  stages: LStage[];
  lanes: LLane[];
  vertebrae: LVertebra[];
  paths: LPath[];
  markers: LMarker[];
  bounds: { minX: number; minY: number; maxX: number; maxY: number };
}

export interface LayoutOptions {
  /** Stages whose default folded/open state the person flipped. */
  toggled: ReadonlySet<string>;
  describe(node: KeelNode): string;
}

export const HEAD_W = 150;
/** The thin, curling tail between the intent card and the body. */
export const TAIL_W = 64;
/** The skull's length along the spine, from its back to the snout. */
export const SKULL = 150;
/** Room between a returning claw and the head, for the horn swept back under the jaw. */
const CLAW_CLEAR = SKULL * 0.62;
/** Belly ribs hang down from the body and sweep a little back, toward the tail. */
const BELLY = { cos: Math.cos((74 * Math.PI) / 180), sin: Math.sin((74 * Math.PI) / 180), lean: -1 as const };
/** How far a dorsal spine's tip sweeps back per unit of height. */
const SWEEP = 0.5;
/**
 * A dragon's ridge rises and falls: neighbouring spines of equal work still differ a
 * little, in a fixed rhythm, so the back never reads as a comb.
 */
const RHYTHM = [1, 0.84, 1.12, 0.9, 1.04, 0.8, 0.96];
const rhythm = (i: number) => RHYTHM[i % RHYTHM.length]!;
/** Folded stages are small enough to swing harder: lengths and spacing both vary. */
const MINI_SWING = [1, 0.58, 1.34, 0.76, 1.16, 0.5, 0.92, 1.26];
const MINI_JITTER = [0, 3, -2, 4, -3, 1, -1];
function countAll(node: KeelNode): number {
  return node.children.reduce((n, c) => n + 1 + countAll(c), 0);
}
/** A dorsal spine grows with the work it holds, but never towers over the rest. */
const dorsalHeight = (node: KeelNode, i: number) => Math.min(150, (60 + 20 * Math.sqrt(countAll(node))) * rhythm(i));
/** Finer ribs grow off a rib at a shallow angle, on the far side from its spurs. */
const SUB = { cos: Math.cos((20 * Math.PI) / 180), sin: Math.sin((20 * Math.PI) / 180) };
const FIRST = 42; // along a rib, from the spine to its first spur
const STEP = 36; // along a rib, between spurs
const TAIL = 22; // past the last spur, before the tip
const LEAF_RIB = 58;
const SPUR = 20; // a spur's length
const SPUR_DOT = 14;
const SUB_FIRST = 40;
const SUB_SPUR = 15;
const TIP_LABEL_H = 18;
const LABEL_MAX = 112;
/** Deeper levels open when you drill in. */
const MAX_DEPTH = 3;

/** Rough text width for the 11–13px UI font: CJK is square, Latin about half. */
export function textWidth(text: string, px = 12.5): number {
  let w = 0;
  for (const ch of text) w += ch.charCodeAt(0) > 0x2e80 ? px : px * 0.58;
  return Math.ceil(w);
}

type Pt = [number, number];
const lerp = (a: Pt, b: Pt, t: number): Pt => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
/** Point on a quadratic curve. */
export function quad(a: Pt, c: Pt, b: Pt, t: number): Pt {
  return lerp(lerp(a, c, t), lerp(c, b, t), t);
}
const f = (n: number) => Math.round(n * 10) / 10;
/**
 * A bone along a gentle curve: wide at the root, narrowing to a rounded tip.
 * Returned as a closed outline to be filled.
 */
export function taper(a: Pt, c: Pt, b: Pt, w0: number, w1: number): string {
  const n = 18;
  const left: Pt[] = [];
  const right: Pt[] = [];
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    const p = quad(a, c, b, t);
    const d = lerp([c[0] - a[0], c[1] - a[1]], [b[0] - c[0], b[1] - c[1]], t);
    const len = Math.hypot(d[0], d[1]) || 1;
    // Swell a little just past the root, like a real rib, then thin out.
    const w = (w0 + (w1 - w0) * t) * (1 + 0.18 * Math.sin(Math.PI * Math.min(1, t * 2.2))) / 2;
    left.push([p[0] - (d[1] / len) * w, p[1] + (d[0] / len) * w]);
    right.push([p[0] + (d[1] / len) * w, p[1] - (d[0] / len) * w]);
  }
  const end = right[n]!;
  const pts = left.map((q) => `${f(q[0])} ${f(q[1])}`).join(" L");
  const back = right
    .slice()
    .reverse()
    .slice(1)
    .map((q) => `${f(q[0])} ${f(q[1])}`)
    .join(" L");
  const r = Math.max(0.4, w1 / 2);
  return `M${pts} A${f(r)} ${f(r)} 0 0 1 ${f(end[0])} ${f(end[1])} L${back} Z`;
}
/**
 * A dorsal spine: a neural spine rising from its vertebra and curving back toward
 * the tail, broad at the root and thinning to a rounded tip.
 */
export function dorsalCurve(bx: number, h: number, sweep: number): [Pt, Pt, Pt] {
  return [
    [bx, -3],
    [bx - h * sweep * 0.12, -h * 0.58],
    [bx - h * sweep, -h],
  ];
}
export function dorsal(bx: number, h: number, base: number, sweep: number): string {
  const [B, C, T] = dorsalCurve(bx, h, sweep);
  return taper(B, C, T, base, Math.max(1.4, base * 0.16));
}
/** The lit ridge along a bone: its centre line, stopping short of both ends. */
export function ridge(a: Pt, c: Pt, b: Pt): string {
  const p = quad(a, c, b, 0.12);
  const q = quad(a, c, b, 0.86);
  const m = quad(a, c, b, 0.5);
  // Control point of the sub-curve through p, m, q.
  const k: Pt = [2 * m[0] - (p[0] + q[0]) / 2, 2 * m[1] - (p[1] + q[1]) / 2];
  return `M${f(p[0])} ${f(p[1])} Q${f(k[0])} ${f(k[1])} ${f(q[0])} ${f(q[1])}`;
}
/** Control point that bows a straight segment sideways by `bow` of its length. */
function bowed(a: Pt, b: Pt, bow: number): Pt {
  const m = lerp(a, b, 0.5);
  return [m[0] - (b[1] - a[1]) * bow, m[1] + (b[0] - a[0]) * bow];
}

const prefixOf = (n: KeelNode) => (n.lane === "side" ? t("roadmapNodes.branch") : n.lane === "experiment" ? t("roadmapNodes.experiment") : "");
const spurLabelW = (n: KeelNode) => Math.min(LABEL_MAX, textWidth(n.title, 11) + 6);

const isExperiment = (n: KeelNode) => n.lane === "experiment";

/** Side quests anywhere under a stage leave the spine from that stage, as claws. */
function collectClaws(node: KeelNode, out: KeelNode[] = []): KeelNode[] {
  for (const child of node.children) {
    out.push(...child.branches.filter((b) => !isExperiment(b)));
    collectClaws(child, out);
  }
  return out;
}

/**
 * Experiments under a stage grow from the task they came from. Each comes with the
 * chain of hosts from that task up to the stage, so a host too deep to be drawn can
 * hand it to the nearest ancestor that is.
 */
function collectSourced(node: KeelNode, chain: KeelNode[] = [], out: Array<{ node: KeelNode; hosts: KeelNode[] }> = []) {
  for (const child of node.children) {
    const hosts = [child, ...chain];
    for (const b of child.branches) if (isExperiment(b)) out.push({ node: b, hosts });
    collectSourced(child, hosts, out);
  }
  return out;
}

interface SubPlan {
  node: KeelNode;
  /** Horizontal distance of each spur from the sub-rib's root. */
  spurs: number[];
  length: number; // horizontal reach of the sub-rib
  tipW: number;
}
interface RibPlan {
  node: KeelNode;
  side: Side;
  depth: number;
  /** Distance along the rib of each child, and the finer rib it grows if any. */
  items: Array<{ node: KeelNode; s: number; sub: SubPlan | null }>;
  length: number;
  tipW: number;
  /** Room needed to the left / right of the rib line, at any height. */
  left: number;
  right: number;
}
/** What a direction occupies below the spine, as bands relative to its vertebra. */
interface Band {
  y0: number;
  y1: number;
  xl: number;
  xr: number;
}
/**
 * The bands a belly rib fills: each spur's name to its left, each finer rib and its
 * name to its right, the rib itself. Neighbouring directions only need to keep apart
 * where their bands share a height, so a deep finer rib does not push the next
 * direction away when that one's names sit higher up.
 */
function bandsOf(p: RibPlan | null): Band[] {
  if (!p) return [{ y0: -10, y1: 14, xl: -10, xr: 10 }];
  const at = (s: number) => -BELLY.cos * s;
  const bands: Band[] = [{ y0: 0, y1: p.length * BELLY.sin + 8, xl: at(p.length) - 8, xr: 8 }];
  for (const { node, s, sub } of p.items) {
    const x = at(s);
    const y = s * BELLY.sin;
    if (!sub) bands.push({ y0: y - 10, y1: y + 10, xl: x - SPUR - SPUR_DOT / 2 - 5 - spurLabelW(node), xr: x + 6 });
    else {
      // A finer rib runs forward and down: slice it, so only the part at a height counts there.
      const drop = sub.length * (SUB.sin / SUB.cos);
      const names = Math.max(0, ...sub.node.children.map((c) => spurLabelW(c) + 26));
      for (let k = 0; k < 4; k++)
        bands.push({
          y0: y + (drop * k) / 4 - 14,
          y1: y + (drop * (k + 1)) / 4 + SUB_SPUR + 18,
          xl: x - 6,
          xr: x + (sub.length * (k + 1)) / 4 + (k === 3 ? Math.max(names, 8 + sub.tipW) : names),
        });
    }
  }
  return bands;
}

function planSub(node: KeelNode, describe: (n: KeelNode) => string): SubPlan {
  const spurs: number[] = [];
  let x = SUB_FIRST;
  node.children.forEach((c, i) => {
    spurs.push(x);
    if (i < node.children.length - 1) x += Math.max(48, spurLabelW(c) + 30);
  });
  const lastW = node.children.length ? spurLabelW(node.children.at(-1)!) + 26 : 0;
  const length = x + Math.max(26, lastW);
  const tipW = textWidth(node.title, 11.5) + textWidth(describe(node), 11) + 22;
  return { node, spurs, length, tipW };
}

function planRib(node: KeelNode, side: Side, depth: number, describe: (n: KeelNode) => string): RibPlan {
  const tipW = textWidth(prefixOf(node) + node.title, 12.5) + textWidth(describe(node), 11) + (node.isNew ? 40 : 22);
  const items: RibPlan["items"] = [];
  let s = FIRST;
  let left = 0;
  let right = 0;
  for (const child of node.children) {
    if (child.children.length > 0 && depth + 1 < MAX_DEPTH) {
      const sub = planSub(child, describe);
      items.push({ node: child, s, sub });
      right = Math.max(right, sub.length + 8 + sub.tipW);
      // The next spur waits until this finer rib's spurs are behind it.
      const rise = sub.length * SUB.sin + SUB_SPUR + 22;
      s += Math.max(STEP, rise / BELLY.sin);
    } else {
      items.push({ node: child, s, sub: null });
      left = Math.max(left, SPUR + SPUR_DOT / 2 + 5 + spurLabelW(child));
      s += STEP;
    }
  }
  const length = items.length ? s - STEP + TAIL + 8 : LEAF_RIB;
  return { node, side, depth, items, length, tipW, left: Math.max(left, 12), right: Math.max(right, 12) };
}

function ribTone(node: KeelNode, planned: boolean): Tone {
  if (node.lane === "side") return planned ? "side-plan" : "side";
  if (node.lane === "experiment") return "experiment";
  if (planned || node.state === "todo") return "rib-plan";
  return node.state === "done" ? "rib-done" : "rib";
}

export function layoutKeel(spine: KeelNode, opts: LayoutOptions): KeelLayout {
  const out: KeelLayout = {
    spine: { from: 0, solidTo: 0, to: 0 },
    now: 0,
    head: NaN,
    goal: { x: 0, y: 0 },
    stages: [],
    lanes: [],
    vertebrae: [],
    paths: [],
    markers: [],
    bounds: { minX: -10, minY: -80, maxX: 0, maxY: 80 },
  };
  let order = 0;
  const grow = (x: number, y: number) => {
    const b = out.bounds;
    b.minX = Math.min(b.minX, x);
    b.maxX = Math.max(b.maxX, x);
    b.minY = Math.min(b.minY, y);
    b.maxY = Math.max(b.maxY, y);
  };

  /** A spur: a short bone off its parent, with the task at its end. */
  const spur = (node: KeelNode, x0: number, y0: number, x1: number, y1: number, depth: number, side: "left" | "right" | "below", tone: Tone, bow = 0.12) => {
    const a: Pt = [x0, y0];
    const b: Pt = [x1, y1];
    out.paths.push({ key: `sp:${node.id}`, d: taper(a, bowed(a, b, bow), b, depth <= 2 ? 2 : 1.5, 0.7), tone, depth: depth + 1, bone: true, origin: a, order });
    const width = spurLabelW(node);
    out.vertebrae.push({ key: `v:${node.id}`, node, x: x1, y: y1, depth, label: { text: node.title, width, side, muted: isFinished(node) }, order });
    grow(side === "left" ? x1 - width - 14 : x1 - 10, y1 - 12);
    grow(side === "left" ? x1 + 10 : x1 + width + 14, y1 + (side === "below" ? 28 : 12));
  };

  /** A belly rib: hangs from its vertebra, carries the direction's tasks as spurs and finer ribs. */
  const placeBelly = (p: RibPlan, bx: number, planned: boolean) => {
    const ux = BELLY.lean * BELLY.cos;
    const uy = -p.side * BELLY.sin;
    const tone = ribTone(p.node, planned);
    const tx = bx + ux * p.length;
    const ty = uy * p.length;
    const B: Pt = [bx, 4];
    const T: Pt = [tx, ty];
    // Leaves the body straight down, then curls back like a rib round a chest.
    const C: Pt = [bx + ux * p.length * 0.12, uy * p.length * 0.7];
    const at = (s: number): Pt => quad(B, C, T, Math.min(1, s / p.length));
    out.paths.push({ key: `bl:${p.node.id}`, d: taper(B, C, T, 10, 2), ridge: ridge(B, C, T), tone, depth: 2, bone: true, origin: B, order });
    grow(tx - 12, ty + 12);
    for (const { node, s, sub } of p.items) {
      const [px, py] = at(s);
      const childTone = ribTone(node, planned);
      if (!sub) {
        spur(node, px, py, px - SPUR, py, p.depth + 1, "left", childTone, 0.16 * p.side);
        continue;
      }
      // A finer rib: reaches forward and a little down, away from the body.
      const ex = px + sub.length;
      const ey = py - p.side * sub.length * (SUB.sin / SUB.cos);
      const P: Pt = [px, py];
      const E: Pt = [ex, ey];
      const Q = bowed(P, E, -p.side * 0.1);
      const on = (h: number): Pt => quad(P, Q, E, Math.min(1, h / sub.length));
      out.paths.push({ key: `r:${node.id}`, d: taper(P, Q, E, 6, 1.4), ridge: ridge(P, Q, E), tone: childTone, depth: p.depth + 1, bone: true, origin: P, order });
      out.markers.push({ key: `j:${node.id}`, kind: "joint", x: px, y: py, tone: "main", filled: true, r: 2.4 });
      out.lanes.push({ key: `lh:${node.id}`, node, x: ex + 6, y: ey, depth: p.depth + 1, anchor: "right", order });
      grow(ex + 8 + sub.tipW, ey - 12);
      grow(ex, ey + 14);
      node.children.forEach((c, i) => {
        const [sx, sy] = on(sub.spurs[i]!);
        spur(c, sx, sy, sx, sy - p.side * SUB_SPUR, p.depth + 2, "right", ribTone(c, planned), 0.18 * p.side);
      });
    }
  };

  /**
   * The body of an open stage: one vertebra per direction, each with a dorsal spine
   * above (its name at the tip) and, if it holds tasks, a belly rib below. Returns the end.
   */
  const placeBody = (nodes: KeelNode[], x0: number, planned: boolean): number => {
    let prevBx = -Infinity;
    let end = x0 + 20;
    const placed: Band[] = [];
    const boxes: Array<{ l: number; r: number; top: number; bottom: number }> = [];
    nodes.forEach((node, i) => {
      const deep = node.children.length > 0;
      const p = deep ? planRib(node, -1, 1, opts.describe) : null;
      // Spur names reach back to the left of the belly rib; finer ribs reach forward.
      const bands = bandsOf(p);
      const reach = Math.max(...bands.map((b) => -b.xl));
      let bx = Number.isFinite(prevBx) ? prevBx + 40 : x0 + reach + 8;
      // Close up to everything already below the spine, but only where heights meet.
      for (const b of bands)
        for (const o of placed) if (b.y0 < o.y1 + 4 && o.y0 < b.y1 + 4) bx = Math.max(bx, o.xr - b.xl + 14);
      const tipW = textWidth(prefixOf(node) + node.title, 12.5) + textWidth(opts.describe(node), 11) + (node.isNew ? 40 : 22);
      // A spine with no tasks of its own ends in its node; its name sits just above that.
      const lift = deep ? 0 : 10;
      let h = dorsalHeight(node, i);
      // A spine without tasks carries its holder's bone at the tip, under the name: keep that clear too.
      const box = (x: number, hh: number) => {
        const tx = x - hh * SWEEP;
        return { l: tx - tipW / 2, r: tx + tipW / 2, top: -hh - lift - 26, bottom: deep ? -hh - 4 : -hh + 12 };
      };
      const hits = (b: (typeof boxes)[number]) =>
        boxes.slice(-3).some((o) => b.l < o.r + 10 && o.l < b.r + 10 && b.top < o.bottom + 4 && o.top < b.bottom + 4);
      // Names that would collide stand at different heights first — the ridge rises — and only then move apart.
      let b = box(bx, h);
      for (let tries = 0; hits(b) && tries < 2; tries++) {
        h = Math.min(176, h + 30);
        b = box(bx, h);
      }
      while (hits(b)) {
        bx += 12;
        b = box(bx, h);
      }
      boxes.push(b);
      const tone = ribTone(node, planned);
      const T: Pt = [bx - h * SWEEP, -h];
      const base = Math.min(16, 9 + h * 0.05);
      out.paths.push({ key: `r:${node.id}`, d: dorsal(bx, h, base, SWEEP), ridge: ridge(...dorsalCurve(bx, h, SWEEP)), tone, depth: 1, bone: true, origin: [bx, 0], order });
      out.markers.push({ key: `j:${node.id}`, kind: "joint", x: bx, y: 0, tone: "main", filled: true, r: 5 });
      out.lanes.push({ key: `lh:${node.id}`, node, x: T[0], y: T[1] - lift, depth: 1, anchor: "above", order });
      if (!deep) out.vertebrae.push({ key: `v:${node.id}`, node, x: T[0], y: T[1], depth: 1, self: true, order });
      else placeBelly(p!, bx, planned);
      grow(b.l, b.top);
      grow(b.r, 0);
      order++;
      prevBx = bx;
      for (const o of bands) placed.push({ ...o, xl: o.xl + bx, xr: o.xr + bx });
      end = Math.max(end, bx + Math.max(...bands.map((o) => o.xr)) + 10, b.r);
    });
    bodyFloor = Math.max(0, ...placed.map((o) => o.y1));
    return end + 18;
  };
  /** How far the last body's belly ribs and their names reach below the spine. */
  let bodyFloor = 0;

  /**
   * A folded stage keeps its shape as a low ridge growing out of its own capsule: one
   * small spine per direction, swept back, taller where there was more work, with a
   * forked spur for each of its sub-tasks (the fractal, folded). Claws and whiskers
   * show as small stubs below. Stages ahead are bare spine.
   */
  const placeMini = (stage: KeelNode, capX: number, capW: number, when: "past" | "current" | "future"): number => {
    if (when === "future") return capX + capW;
    const tone: Tone = stage.state === "done" ? "rib-done" : "rib";
    const nodes = stage.children;
    const anchor = capX + capW - 14;
    const step = Math.min(16, (capW - 24) / Math.max(1, nodes.length - 1));
    nodes.forEach((node, i) => {
      // Neighbours never match: a wide, fixed swing on top of the work each holds.
      const x = anchor - i * step + MINI_JITTER[(i + stage.id.length) % MINI_JITTER.length]!;
      const swing = MINI_SWING[(i * 3 + stage.id.length) % MINI_SWING.length]!;
      const len = (24 + 8 * Math.min(Math.sqrt(countAll(node)) * 2, 6)) * swing;
      const [B, C, T] = dorsalCurve(x, len, 0.62);
      out.paths.push({ key: `mini:${node.id}`, d: dorsal(x, len, 5 + len * 0.05, 0.62), ridge: ridge(B, C, T), tone, depth: 2, bone: true, origin: [x, 0], order });
      const spurs = Math.min(node.children.length, 3);
      for (let k = 0; k < spurs; k++) {
        // Forked spurs split off the spine itself toward the tip and reach back, like antlers.
        const t0 = 0.42 + k * (0.42 / spurs);
        const P = quad(B, C, T, t0);
        const along = quad(B, C, T, Math.min(1, t0 + 0.08));
        const dx = along[0] - P[0];
        const dy = along[1] - P[1];
        const dl = Math.hypot(dx, dy) || 1;
        const turn = (k % 2 === 0 ? -1 : 1) * 0.55;
        const cs = Math.cos(turn);
        const sn = Math.sin(turn);
        const L = (8 + (spurs - k) * 2.5) * Math.min(1.2, swing);
        const E: Pt = [P[0] + ((dx * cs - dy * sn) / dl) * L, P[1] + ((dx * sn + dy * cs) / dl) * L];
        out.paths.push({ key: `mini:${node.id}:${k}`, d: taper(P, bowed(P, E, 0.1), E, 2, 0.6), tone, depth: 3, bone: true, origin: P, order });
      }
      grow(T[0] - 14, -len - 10);
      // Below, a short belly rib for a direction that held tasks, its length the tasks it held.
      if (node.children.length > 0) {
        const down = (16 + 6 * Math.min(node.children.length, 5)) * MINI_SWING[(i * 5 + 2 + stage.id.length) % MINI_SWING.length]!;
        const R: Pt = [x + 3, 8];
        const RT: Pt = [x + 3 - down * 0.34, 8 + down];
        const RC: Pt = [x + 3 + down * 0.04, 8 + down * 0.62];
        out.paths.push({ key: `minib:${node.id}`, d: taper(R, RC, RT, 4.5 + down * 0.04, 1.2), ridge: ridge(R, RC, RT), tone, depth: 2, bone: true, origin: R, order });
        grow(RT[0] - 8, RT[1] + 8);
      }
      order++;
    });
    // Claws (come back) and whiskers (do not), small, under the capsule.
    stage.branches.forEach((node, i) => {
      const a = capX + 18 + i * 26;
      const experiment = node.lane === "experiment";
      const tone: Tone = experiment ? "experiment" : "side";
      out.paths.push({
        key: `mini:${node.id}`,
        d: experiment ? `M${a} 12 C${a + 2} 26,${a + 10} 34,${a + 20} 38` : `M${a} 12 C${a} 34,${a + 22} 34,${a + 22} 12`,
        tone,
        depth: 2,
        origin: [a, 12],
        order,
      });
      if (experiment) out.markers.push({ key: `mx:${node.id}`, kind: node.state === "abandoned" ? "cross" : "open", x: a + 20, y: 38, tone: "experiment", filled: false });
      grow(a + 26, 46);
      order++;
    });
    return capX + capW;
  };

  /**
   * Side quests are claws: they reach down from the body, run their course and come
   * back. Experiments are whiskers: from `from` (the snout) they trail off and end.
   */
  const placeBranches = (nodes: KeelNode[], x0: number, planned: boolean, from?: Pt): number => {
    let x = x0;
    nodes.forEach((node) => {
      const depthY = 104;
      const tone = ribTone(node, planned || node.state === "todo");
      const labelW = textWidth(prefixOf(node) + node.title, 12.5) + textWidth(opts.describe(node), 11) + 24;
      const spurs = node.children.map((c) => Math.max(56, spurLabelW(c) + 30));
      const experiment = node.lane === "experiment";
      // A claw runs only as long as its tasks need; its name may reach on under the way back.
      const run = (experiment ? Math.max(labelW + 10, 30 + spurs.reduce((a, b) => a + b, 0)) : Math.max(60, 30 + spurs.reduce((a, b) => a + b, 0))) + 20;
      const a = from ? from[0] : x;
      const y0 = from ? from[1] : 0;
      const flat = a + 70;
      const flatEnd = flat + run;
      out.paths.push({
        key: `b:${node.id}`,
        d: experiment
          ? `M${a} ${y0} C${a + 30} ${y0 + 10},${a + 20} ${depthY},${flat} ${depthY} H${flatEnd}`
          : `M${a} ${y0} C${a + 44} ${y0},${a + 26} ${depthY},${flat} ${depthY} H${flatEnd} C${flatEnd + 44} ${depthY},${flatEnd + 26} 0,${flatEnd + 70} 0`,
        tone,
        depth: 1,
        origin: [a, y0],
        order,
      });
      out.lanes.push({ key: `lh:${node.id}`, node, x: flat + 4, y: depthY, depth: 1, anchor: "below", order });
      let sx = flat + 30;
      node.children.forEach((c, j) => {
        spur(c, sx, depthY, sx, depthY - SUB_SPUR, 2, "right", ribTone(c, planned), 0.18);
        sx += spurs[j]!;
      });
      order++;
      if (experiment) {
        out.markers.push({ key: `m:${node.id}`, kind: node.state === "abandoned" ? "cross" : "open", x: flatEnd, y: depthY, tone: "experiment", filled: false });
        x = Math.max(x, flatEnd + 30);
        // Further whiskers trail a little lower.
        if (from) from = [from[0] - 6, from[1] + 4];
      } else {
        out.markers.push({ key: `m:${node.id}`, kind: "merge", x: flatEnd + 70, y: 0, tone: "side", filled: node.state === "done" });
        // Names sit centred under the start of the run: the next claw's must clear this one's.
        x = Math.max(flatEnd + 90, flat + labelW);
        clawsEnd = flatEnd + 70;
      }
      grow(Math.min(a, flat + 4 - labelW / 2), depthY - 40);
      grow(Math.max(flatEnd + 70, flat + 4 + labelW / 2), depthY + 40);
    });
    return x;
  };
  /** Where the last claw lands back on the spine. */
  let clawsEnd = -Infinity;

  /**
   * Experiments that came from a task grow from that task's bone: down past the
   * body's belly ribs, then along under it like a claw that never comes back — it
   * ends in an open ring, or a cross once abandoned. Returns how far right they reach.
   */
  const placeSourced = (items: Array<{ node: KeelNode; hosts: KeelNode[] }>, bodyEnd: number, planned: boolean): number => {
    let right = -Infinity;
    const runs: Array<{ l: number; r: number; y: number }> = [];
    const anchorOf = (hosts: KeelNode[]): Pt | null => {
      for (const h of hosts) {
        const joint = out.markers.find((m) => m.key === `j:${h.id}`);
        if (joint) return [joint.x, joint.y + (joint.y === 0 ? 6 : 3)];
        const v = out.vertebrae.find((m) => m.key === `v:${h.id}`);
        if (v) return [v.x, v.y + 8];
      }
      return null;
    };
    const placed = items
      .map((it) => ({ ...it, at: anchorOf(it.hosts) }))
      .filter((it): it is typeof it & { at: Pt } => it.at !== null)
      .sort((p, q) => p.at[0] - q.at[0]);
    for (const { node, at } of placed) {
      const [ax, ay] = at;
      const labelW = textWidth(prefixOf(node) + node.title, 12.5) + textWidth(opts.describe(node), 11) + 24;
      const spurs = node.children.map((c) => Math.max(56, spurLabelW(c) + 30));
      const run = Math.max(labelW + 10, 30 + spurs.reduce((a, b) => a + b, 0)) + 20;
      const flat = ax + 40;
      const flatEnd = flat + run;
      // Below everything the body hangs; past the body's end, below the claws too.
      let y = Math.max(bodyFloor + 34, ay + 60, 110);
      if (flatEnd > bodyEnd) y = Math.max(y, 156);
      const l = Math.min(ax, flat + 4 - labelW / 2);
      const r = Math.max(flatEnd, flat + 4 + labelW / 2);
      while (runs.some((o) => o.y === y && l - 6 < o.r && o.l < r + 12)) y += 52;
      runs.push({ l, r, y });
      out.paths.push({
        key: `b:${node.id}`,
        d: `M${ax} ${ay} C${ax + 3} ${ay + (y - ay) * 0.62},${ax + 12} ${y},${flat} ${y} H${flatEnd}`,
        tone: "experiment",
        depth: 1,
        origin: [ax, ay],
        order,
      });
      out.lanes.push({ key: `lh:${node.id}`, node, x: flat + 4, y, depth: 1, anchor: "below", order });
      let sx = flat + 30;
      node.children.forEach((c, j) => {
        spur(c, sx, y, sx, y - SUB_SPUR, 2, "right", ribTone(c, planned), 0.18);
        sx += spurs[j]!;
      });
      out.markers.push({ key: `m:${node.id}`, kind: node.state === "abandoned" ? "cross" : "open", x: flatEnd, y, tone: "experiment", filled: false });
      grow(l, ay);
      grow(r + 10, y + 40);
      right = Math.max(right, flatEnd + 10);
      order++;
    }
    return right;
  };

  /** The head at "now": the skull on the spine, whiskers trailing from its snout. */
  const placeHead = (x0: number, whiskers: KeelNode[]): number => {
    const hx = x0 + 10;
    out.head = hx;
    grow(hx - 0.72 * SKULL, -0.9 * SKULL);
    grow(hx + SKULL + 16, 0.6 * SKULL);
    const end = placeBranches(whiskers, hx + SKULL + 10, false, [hx + SKULL - 8, 8]);
    return Math.max(hx + SKULL + 28, end);
  };

  const ci = currentIndex(spine);
  let x = HEAD_W + 30 + TAIL_W;
  let solidTo = HEAD_W + 2;
  /**
   * Body, sourced experiments and claws of one open stretch. Returns where the head
   * (or the next stage) may start: right after the body, or — if claws reach back to
   * the spine — far enough past their landing for the horn swept under the jaw.
   */
  const placeStretch = (stage: KeelNode, x0: number, planned: boolean, claws: KeelNode[], beforeHead: boolean): { end: number; next: number } => {
    const body = placeBody(stage.children, x0, planned);
    placeSourced(collectSourced(stage), body, planned);
    clawsEnd = -Infinity;
    const end = placeBranches(claws, body, planned);
    // A claw coming back must land clear of the horn the skull sweeps back under its jaw.
    return { end, next: beforeHead && claws.length ? Math.max(end, clawsEnd + CLAW_CLEAR) : end + 26 };
  };

  if (spine.kind !== "root") {
    // Drilled in: the focused node is a smaller dragon, its children the body.
    // Only experiments on the focused node itself trail from the snout as whiskers.
    const claws = [...spine.branches.filter((n) => !isExperiment(n)), ...collectClaws(spine)];
    const { next } = placeStretch(spine, x, false, claws, true);
    x = placeHead(next - 16, spine.branches.filter(isExperiment)) + 16;
    solidTo = out.head;
    x += 10;
  } else {
    let prevOpen = false;
    spine.children.forEach((stage, i) => {
      const when = i < ci ? "past" : i === ci ? "current" : "future";
      // Only the stage being worked on is open; the head sits right after it.
      const defaultOpen = i === ci;
      const open = stage.children.length + stage.branches.length > 0 && defaultOpen !== opts.toggled.has(stage.id);
      const label = `${stage.tag ?? ""} ${stage.title}`;
      // A folded stage's spines sweep back; they must not reach into the open stage before it.
      if (prevOpen && !open && when !== "future") x += 56;
      const width = textWidth(label, 12.5) + (when === "current" ? 92 : 58) + (stage.children.length ? 22 : 0);
      out.stages.push({ key: `s:${stage.id}`, node: stage, x, width, done: countDone(stage.children), total: stage.children.length, when, folded: !open });
      order = 0;
      if (when === "current") out.now = x;
      const after = x + width + 16;
      prevOpen = open;
      // The stage's own branches (and, at "now", the spine's): experiments here have no
      // source task, so at "now" they are whiskers; anywhere else they run as claws do.
      const own = [...stage.branches, ...(when === "current" ? spine.branches : [])];
      const whiskers = when === "current" ? own.filter(isExperiment) : [];
      if (!open) {
        x = Math.max(after, placeMini(stage, x, width, when) + 16);
      } else {
        const claws = [...own.filter((n) => !whiskers.includes(n)), ...collectClaws(stage)];
        const { end, next } = placeStretch(stage, after, when === "future", claws, when === "current");
        if (when !== "current") out.markers.push({ key: `se:${stage.id}`, kind: "stage-end", x: end, y: 0, tone: "main", filled: stage.state === "done" });
        x = next;
      }
      if (when === "current") {
        x = placeHead(x - 16, open ? whiskers : []) + 16;
        solidTo = out.head;
      } else if (when === "past") solidTo = x;
    });
    if (Number.isNaN(out.head)) {
      // Everything is walked: the dragon has reached its pearl.
      x = placeHead(x - 10, []) + 10;
      solidTo = out.head;
    }
  }

  const goalX = x + 40;
  out.goal = { x: goalX, y: 0 };
  out.spine = { from: HEAD_W + 2, solidTo: Math.min(solidTo, goalX - 24), to: goalX - 24 };
  grow(-10, -70);
  grow(goalX + 70, 70);
  return out;
}
