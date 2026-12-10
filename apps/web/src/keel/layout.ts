import { countDone, currentIndex, isFinished, type KeelNode } from "./model";

/**
 * Pure layout of the keel, drawn as a keel and not as a commit graph.
 *
 * - The main keel runs left → right from the intent to the goal and sets the direction.
 *   Milestones are its stages, sitting on it as capsules.
 * - Inside an open stage, every work direction is a rib: a small keel that leaves the
 *   spine at an angle, alternating up and down. It never merges back into the spine.
 * - A rib's own tasks grow on that rib as short spurs. A task that has tasks of its own
 *   becomes a finer rib growing out of its parent rib, and its tasks grow on it — the same
 *   grammar one level down (fractal). Deeper levels open by drilling in.
 * - Side quests leave the spine below, run their own course and come back; experiments
 *   leave and do not come back.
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
/** Ribs lean forward, toward the goal. */
const RIB = { cos: Math.cos((58 * Math.PI) / 180), sin: Math.sin((58 * Math.PI) / 180) };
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
/** Control point that bows a straight segment sideways by `bow` of its length. */
function bowed(a: Pt, b: Pt, bow: number): Pt {
  const m = lerp(a, b, 0.5);
  return [m[0] - (b[1] - a[1]) * bow, m[1] + (b[0] - a[0]) * bow];
}

const prefixOf = (n: KeelNode) => (n.lane === "side" ? "支线 · " : n.lane === "experiment" ? "试验 · " : "");
const spurLabelW = (n: KeelNode) => Math.min(LABEL_MAX, textWidth(n.title, 11) + 6);

/** Branches anywhere under a stage leave the spine from that stage. */
function collectBranches(node: KeelNode, out: KeelNode[] = []): KeelNode[] {
  for (const child of node.children) {
    out.push(...child.branches);
    collectBranches(child, out);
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
      s += Math.max(STEP, rise / RIB.sin);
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

  const placeRib = (p: RibPlan, bx: number, planned: boolean) => {
    const ux = RIB.cos;
    const uy = -p.side * RIB.sin;
    const tone = ribTone(p.node, planned);
    const tx = bx + ux * p.length;
    const ty = uy * p.length;
    // A rib leaves the spine nearly upright and sweeps forward toward the goal.
    const B: Pt = [bx, 0];
    const T: Pt = [tx, ty];
    const C: Pt = [bx + ux * p.length * 0.18, uy * p.length * 0.72];
    const at = (s: number): Pt => quad(B, C, T, Math.min(1, s / p.length));
    out.paths.push({ key: `r:${p.node.id}`, d: taper(B, C, T, p.depth === 1 ? 5 : 3, 1.1), tone, depth: p.depth, bone: true, origin: B, order });
    out.markers.push({ key: `j:${p.node.id}`, kind: "joint", x: bx, y: 0, tone: "main", filled: true, r: 4.2 });
    // A leaf rib ends in its own node, so its name stands clear of it.
    const lift = p.items.length === 0 ? 10 : 0;
    out.lanes.push({ key: `lh:${p.node.id}`, node: p.node, x: tx, y: ty - p.side * lift, depth: p.depth, anchor: p.side === 1 ? "above" : "below", order });
    grow(tx - p.tipW / 2, ty - p.side * (TIP_LABEL_H + 6));
    grow(tx + p.tipW / 2, ty);
    if (p.items.length === 0) {
      out.vertebrae.push({ key: `v:${p.node.id}`, node: p.node, x: tx, y: ty, depth: p.depth, self: true, order });
      return;
    }
    for (const { node, s, sub } of p.items) {
      const [px, py] = at(s);
      const childTone = ribTone(node, planned);
      if (!sub) {
        spur(node, px, py, px - SPUR, py, p.depth + 1, "left", childTone, 0.16 * p.side);
        continue;
      }
      // A finer rib: same side, shallow, leaning forward.
      const ex = px + sub.length;
      const ey = py - p.side * sub.length * (SUB.sin / SUB.cos);
      const P: Pt = [px, py];
      const E: Pt = [ex, ey];
      // The twig bows away from the spine, like a branch reaching out.
      const Q = bowed(P, E, -p.side * 0.1);
      const on = (h: number): Pt => quad(P, Q, E, Math.min(1, h / sub.length));
      out.paths.push({ key: `r:${node.id}`, d: taper(P, Q, E, 2.8, 0.9), tone: childTone, depth: p.depth + 1, bone: true, origin: P, order });
      out.markers.push({ key: `j:${node.id}`, kind: "joint", x: px, y: py, tone: "main", filled: true, r: 2.4 });
      out.lanes.push({ key: `lh:${node.id}`, node, x: ex + 6, y: ey, depth: p.depth + 1, anchor: "right", order });
      grow(ex + 8 + sub.tipW, ey - 12);
      node.children.forEach((c, i) => {
        const [sx, sy] = on(sub.spurs[i]!);
        spur(c, sx, sy, sx, sy - p.side * SUB_SPUR, p.depth + 2, "right", ribTone(c, planned), 0.18 * p.side);
      });
    }
  };

  /** Ribs of one stage, alternating sides, each side packed so nothing touches. Returns the stage's end. */
  const placeRibs = (nodes: KeelNode[], x0: number, planned: boolean): number => {
    const cursor = new Map<Side, number>([
      [1, x0],
      [-1, x0 + 34],
    ]);
    const last = new Map<Side, RibPlan | null>([
      [1, null],
      [-1, null],
    ]);
    let end = x0 + 20;
    let prevBase = -Infinity;
    nodes.forEach((node, i) => {
      const side: Side = i % 2 === 0 ? 1 : -1;
      const p = planRib(node, side, 1, opts.describe);
      const prev = last.get(side)!;
      // Spurs reach back to the left; their first one sits FIRST up the rib, already leaning forward.
      let bx = cursor.get(side)!;
      if (prev) bx += Math.max(Math.max(prev.right, prev.tipW / 2) + Math.max(p.left, p.tipW / 2) + 16, 0);
      else bx += Math.max(0, p.left - FIRST * RIB.cos) + 6;
      // Ribs take turns up and down, but never leave the spine at the same point.
      bx = Math.max(bx, prevBase + 52);
      prevBase = bx;
      placeRib(p, bx, planned);
      order++;
      cursor.set(side, bx);
      last.set(side, p);
      end = Math.max(end, bx + p.length * RIB.cos + Math.max(p.tipW / 2, p.right * 0.4), bx + 40);
    });
    return end + 18;
  };

  /**
   * A folded stage keeps its shape in miniature, growing out of its own capsule: one
   * unlabelled rib per direction, paired above and below, longer where there was more
   * work, with a small forked spur for each of its sub-tasks (the fractal, folded).
   * Walked stages sweep back like a wake; stages ahead lean forward.
   */
  const placeMini = (stage: KeelNode, capX: number, capW: number, when: "past" | "current" | "future"): number => {
    const tone: Tone = when === "future" ? "rib-plan" : stage.state === "done" ? "rib-done" : "rib";
    const nodes = [...stage.children, ...stage.branches];
    const lean = when === "future" ? 1 : -1;
    // Roots sit under the capsule, so each rib seems to leave the milestone itself.
    const anchor = lean < 0 ? capX + capW - 16 : capX + 16;
    let reach = capX + capW;
    nodes.forEach((node, i) => {
      const side: Side = i % 2 === 0 ? 1 : -1;
      const pair = Math.floor(i / 2);
      const x = anchor + lean * pair * 22;
      const size = node.children.length;
      const len = 58 + 12 * Math.min(size, 3) + (pair % 2) * 10;
      const B: Pt = [x, 0];
      const T: Pt = [x + lean * len * 0.6, -side * len * 0.8];
      const C: Pt = [x + lean * len * 0.2, -side * len * 0.46];
      const branchTone: Tone = node.lane === "side" ? "side" : node.lane === "experiment" ? "experiment" : tone;
      out.paths.push({ key: `mini:${node.id}`, d: taper(B, C, T, 4, 1), tone: branchTone, depth: 2, bone: true, origin: B, order });
      const spurs = Math.min(size, 3);
      for (let k = 0; k < spurs; k++) {
        // Forked spurs: they split off toward the tip and reach outward, like antlers.
        const P = quad(B, C, T, 0.42 + k * (0.42 / Math.max(1, spurs)));
        const along = quad(B, C, T, Math.min(1, 0.42 + k * (0.42 / Math.max(1, spurs)) + 0.08));
        const dx = along[0] - P[0];
        const dy = along[1] - P[1];
        const dl = Math.hypot(dx, dy) || 1;
        const turn = (k % 2 === 0 ? 1 : -1) * 0.55;
        const cs = Math.cos(turn);
        const sn = Math.sin(turn);
        const L = 15 + (spurs - k) * 2;
        const E: Pt = [P[0] + ((dx * cs - dy * sn) / dl) * L, P[1] + ((dx * sn + dy * cs) / dl) * L];
        out.paths.push({ key: `mini:${node.id}:${k}`, d: taper(P, bowed(P, E, 0.12 * side), E, 1.8, 0.5), tone: branchTone, depth: 3, bone: true, origin: P, order });
      }
      reach = Math.max(reach, T[0] + 8, x + 8);
      grow(Math.min(x, T[0]) - 14, -len - 10);
      grow(Math.max(x, T[0]) + 14, len + 10);
      order++;
    });
    return reach;
  };

  /** Side quests come back to the spine; experiments go and do not return. */
  const placeBranches = (nodes: KeelNode[], x0: number, planned: boolean): number => {
    let x = x0;
    nodes.forEach((node, i) => {
      const side: Side = i % 2 === 0 ? -1 : 1;
      const depthY = -side * 104;
      const tone = ribTone(node, planned || node.state === "todo");
      const labelW = textWidth(prefixOf(node) + node.title, 12.5) + textWidth(opts.describe(node), 11) + 24;
      const spurs = node.children.map((c) => Math.max(56, spurLabelW(c) + 30));
      const run = Math.max(labelW + 10, 30 + spurs.reduce((a, b) => a + b, 0)) + 20;
      const a = x;
      const flat = a + 70;
      const flatEnd = flat + run;
      const experiment = node.lane === "experiment";
      out.paths.push({
        key: `b:${node.id}`,
        d: experiment
          ? `M${a} 0 C${a + 44} 0,${a + 26} ${depthY},${flat} ${depthY} H${flatEnd}`
          : `M${a} 0 C${a + 44} 0,${a + 26} ${depthY},${flat} ${depthY} H${flatEnd} C${flatEnd + 44} ${depthY},${flatEnd + 26} 0,${flatEnd + 70} 0`,
        tone,
        depth: 1,
        origin: [a, 0],
        order,
      });
      out.lanes.push({ key: `lh:${node.id}`, node, x: flat + 4, y: depthY, depth: 1, anchor: side === 1 ? "below" : "above", order });
      let sx = flat + 30;
      node.children.forEach((c, j) => {
        spur(c, sx, depthY, sx, depthY - side * SUB_SPUR, 2, "right", ribTone(c, planned), 0.18 * side);
        sx += spurs[j]!;
      });
      order++;
      if (experiment) {
        out.markers.push({ key: `m:${node.id}`, kind: node.state === "abandoned" ? "cross" : "open", x: flatEnd, y: depthY, tone: "experiment", filled: false });
        x = flatEnd + 30;
      } else {
        out.markers.push({ key: `m:${node.id}`, kind: "merge", x: flatEnd + 70, y: 0, tone: "side", filled: node.state === "done" });
        x = flatEnd + 90;
      }
      grow(a, depthY - 40);
      grow(flatEnd + 70, depthY + 40);
    });
    return x;
  };

  const ci = currentIndex(spine);
  let x = HEAD_W + 30;
  let solidTo = HEAD_W + 2;

  if (spine.kind !== "root") {
    // Drilled in: the focused node is the spine and its children are the ribs.
    let end = placeRibs(spine.children, x, false);
    end = placeBranches([...spine.branches, ...collectBranches(spine)], end, false);
    solidTo = spine.children.length === 0 || spine.children.every(isFinished) ? end : Math.max(x, end - 40);
    x = end + 20;
  } else {
    let prevOpen = false;
    spine.children.forEach((stage, i) => {
      const when = i < ci ? "past" : i === ci ? "current" : "future";
      const defaultOpen = i === ci || i === ci + 1;
      const open = stage.children.length + stage.branches.length > 0 && defaultOpen !== opts.toggled.has(stage.id);
      const label = `${stage.tag ?? ""} ${stage.title}`;
      // Back-swept ribs of a folded stage must not reach into the open stage before it.
      if (prevOpen && !(defaultOpen !== opts.toggled.has(stage.id)) && when !== "future") x += 56;
      const width = textWidth(label, 12.5) + (when === "current" ? 92 : 58) + (stage.children.length ? 22 : 0);
      out.stages.push({ key: `s:${stage.id}`, node: stage, x, width, done: countDone(stage.children), total: stage.children.length, when, folded: !open });
      order = 0;
      if (when === "current") out.now = x;
      const after = x + width + 16;
      prevOpen = open;
      if (!open) {
        x = Math.max(after, placeMini(stage, x, width, when) + 16);
        if (when !== "future") solidTo = x;
        return;
      }
      let end = placeRibs(stage.children, after, when === "future");
      const branches = [...stage.branches, ...collectBranches(stage), ...(when === "current" ? spine.branches : [])];
      end = placeBranches(branches, end, when === "future");
      out.markers.push({ key: `se:${stage.id}`, kind: "stage-end", x: end, y: 0, tone: "main", filled: stage.state === "done" });
      if (when !== "future") solidTo = end;
      x = end + 26;
    });
  }

  const goalX = x + 24;
  out.goal = { x: goalX, y: 0 };
  out.spine = { from: HEAD_W + 2, solidTo: Math.min(solidTo, goalX - 12), to: goalX - 12 };
  grow(-10, -70);
  grow(goalX + 70, 70);
  return out;
}
