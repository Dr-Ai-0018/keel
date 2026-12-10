import { countDone, currentIndex, isFinished, type KeelNode } from "./model";

/**
 * Pure layout for one level of the keel. The focused node is the spine; its children are
 * ribs; their children are vertebrae; a picked vertebra grows twigs from its own children.
 * Only these two levels open at once — deeper ones open when you drill in.
 *
 * Coordinates: the spine runs along y = 0, left to right; "up" ribs have negative y.
 * Each half (above / below the spine) keeps its own cursor, so an up rib and a down rib
 * can share the same stretch of spine without touching.
 */

export type Dir = 1 | -1; // 1 = above the spine
export type Tone = "spine" | "spine-future" | "rib" | "rib-future" | "rib-past" | "side" | "side-plan" | "experiment" | "twig";

export interface LVertebra {
  key: string;
  node: KeelNode;
  x: number;
  y: number;
  size: "md" | "sm";
  label?: { text: string; meta?: string; muted?: boolean };
  /** Small keels carry their colour into the vertebra. */
  lane: KeelNode["lane"];
}
export interface LPath {
  key: string;
  d: string;
  tone: Tone;
}
export interface LRibHead {
  key: string;
  node: KeelNode;
  x: number;
  y: number;
  done: number;
  total: number;
  future: boolean;
}
export interface LCollapsed {
  key: string;
  node: KeelNode;
  x: number;
  y: number;
  dir: Dir;
  /** Folded past ribs print their tag and title as two lines under the vertebra. */
  label: { line1: string; line2?: string; width: number };
}
export interface LBranchHead {
  key: string;
  node: KeelNode;
  x: number;
  y: number;
  dir: Dir;
}
export interface LMarker {
  key: string;
  kind: "fork" | "merge" | "cross" | "open";
  x: number;
  y: number;
  lane: "side" | "experiment";
  filled?: boolean;
}
export interface KeelLayout {
  head: { x: number; y: number };
  now: { x: number; y: number } | null;
  goal: { x: number; y: number };
  vertebrae: LVertebra[];
  paths: LPath[];
  ribHeads: LRibHead[];
  collapsed: LCollapsed[];
  branchHeads: LBranchHead[];
  markers: LMarker[];
  bounds: { minX: number; minY: number; maxX: number; maxY: number };
  /** Rib ids that are open, so the view can toggle them. */
  open: Set<string>;
}

export interface LayoutOptions {
  /** Ribs whose default open/closed state the person flipped. */
  toggled: ReadonlySet<string>;
  selected: string | null;
  describe(node: KeelNode): string;
}

const HEAD_W = 150;
const START = HEAD_W + 48;
const STEP = 42;
const FIRST = 48;
const SHORT = 36;
const LANE = 92;
const NODE_GAP = 60;
const TWIG_GAP = 24;

/** Rough text width for the 12–13px UI font: CJK is square, Latin about half. */
export function textWidth(text: string, px = 12.5): number {
  let w = 0;
  for (const ch of text) w += ch.charCodeAt(0) > 0x2e80 ? px : px * 0.58;
  return Math.ceil(w);
}

export function layoutKeel(spine: KeelNode, opts: LayoutOptions): KeelLayout {
  const out: KeelLayout = {
    head: { x: 0, y: -31 },
    now: null,
    goal: { x: 0, y: 0 },
    vertebrae: [],
    paths: [],
    ribHeads: [],
    collapsed: [],
    branchHeads: [],
    markers: [],
    bounds: { minX: 0, minY: -80, maxX: 0, maxY: 80 },
    open: new Set(),
  };
  const cursor: Record<Dir, number> = { [1]: START, [-1]: START } as Record<Dir, number>;
  let spineX = START;
  const ribs = spine.children;
  const ci = currentIndex(spine);
  let foldedParity: Dir = 1;
  let openParity: Dir = 1;
  let nowX: number | null = null;
  let nowDir: Dir = 1;

  const grow = (x: number, y: number) => {
    const b = out.bounds;
    b.minX = Math.min(b.minX, x);
    b.maxX = Math.max(b.maxX, x);
    b.minY = Math.min(b.minY, y);
    b.maxY = Math.max(b.maxY, y);
  };

  const placeBranches = (branches: KeelNode[], afterX: number, dir: Dir) => {
    for (const branch of branches) {
      const lane = branch.lane === "experiment" ? "experiment" : "side";
      const forkX = Math.max(afterX, cursor[dir]);
      const ly = -dir * LANE;
      const steps = branch.children.length > 0 ? branch.children : [branch];
      const firstX = forkX + 90;
      const lastX = firstX + (steps.length - 1) * NODE_GAP;
      const endX = lastX + 50;
      const merged = lane === "side";
      const mergeX = endX + 72;
      const curveIn = `M${forkX} 0 C${forkX + 30} 0,${forkX + 34} ${ly},${forkX + 62} ${ly} H${endX}`;
      out.paths.push({ key: `b:${branch.id}:out`, d: curveIn, tone: lane === "side" ? "side" : "experiment" });
      out.markers.push({ key: `b:${branch.id}:fork`, kind: "fork", x: forkX, y: 0, lane, filled: true });
      if (merged) {
        const back = `M${endX} ${ly} C${endX + 34} ${ly},${mergeX - 30} 0,${mergeX} 0`;
        out.paths.push({ key: `b:${branch.id}:back`, d: back, tone: branch.state === "done" ? "side" : "side-plan" });
        out.markers.push({ key: `b:${branch.id}:merge`, kind: "merge", x: mergeX, y: 0, lane, filled: branch.state === "done" });
      } else {
        out.markers.push({ key: `b:${branch.id}:end`, kind: branch.state === "abandoned" ? "cross" : "open", x: endX, y: ly, lane });
      }
      steps.forEach((step, i) => {
        out.vertebrae.push({ key: `bv:${step.id}`, node: step, x: firstX + i * NODE_GAP, y: ly, size: "md", lane: step.lane });
      });
      const labelW = Math.max(textWidth(branch.title, 12.5) + 40, textWidth(branch.caption ?? "", 11));
      const headY = dir === 1 ? ly - 58 : ly + 18;
      out.branchHeads.push({ key: `bh:${branch.id}`, node: branch, x: forkX + 60, y: headY, dir });
      const right = Math.max(merged ? mergeX : endX + 12, forkX + 60 + labelW);
      cursor[dir] = right + 20;
      grow(forkX, ly - 60);
      grow(right, ly + 60);
    }
  };

  ribs.forEach((rib, i) => {
    const isOpen = rib.children.length > 0 && (i === ci || i === ci + 1) !== opts.toggled.has(rib.id);
    const isPast = i < ci;
    if (i === ci) nowX = null; // set after placement

    if (!isOpen) {
      const dir = foldedParity;
      foldedParity = (-foldedParity) as Dir;
      const line1 = rib.tag ?? rib.title;
      const line2 = rib.tag ? rib.title : undefined;
      const w = Math.max(44, textWidth(line1, 10.5), line2 ? textWidth(line2, 10.5) : 0) + 6;
      const x = Math.max(spineX, cursor[dir] + w / 2);
      const y = -dir * SHORT;
      out.paths.push({ key: `r:${rib.id}`, d: `M${x} 0 V${y}`, tone: isFinished(rib) ? "rib-past" : "rib-future" });
      out.vertebrae.push({ key: `v:${rib.id}`, node: rib, x, y, size: "md", lane: rib.lane });
      out.collapsed.push({ key: `c:${rib.id}`, node: rib, x, y: dir === 1 ? y - 46 : y + 15, dir, label: { line1, line2, width: w } });
      cursor[dir] = x + w / 2 + 10;
      spineX = x + 30;
      if (i === ci) {
        nowX = x;
        nowDir = dir;
      }
      grow(x, y - dir * 70);
      if (rib.branches.length) placeBranches(rib.branches, x + 52, (-dir) as Dir);
      if (i === ci && spine.branches.length) placeBranches(spine.branches, x + 52, (-dir) as Dir);
      return;
    }

    out.open.add(rib.id);
    const dir = openParity;
    openParity = (-openParity) as Dir;
    const kids = rib.children;
    const labels = kids.map((kid) => ({ text: kid.title, meta: opts.describe(kid) }));
    const labelW = Math.max(...labels.map((l) => textWidth(l.text) + textWidth(l.meta ?? "", 11) + 14 + (0)));
    const tagW = textWidth(`${rib.tag ?? ""}${rib.title}`, 13.5) + 70;

    // Twig: the picked vertebra (or, by default, the first busy one) opens its children.
    const twigHost =
      kids.find((k) => k.id === opts.selected && k.children.length > 0) ??
      (opts.selected === null && i === ci ? kids.find((k) => k.state === "running" && k.children.length > 0) : undefined);
    const twigSteps = twigHost?.children ?? [];
    const twigLabelW = twigSteps.length ? Math.max(...twigSteps.map((s) => textWidth(s.title, 11.5))) + 34 : 0;
    const twigGap = twigSteps.length ? 46 : 0;
    const width = Math.max(20 + labelW + twigGap + twigLabelW, tagW - 24) + 24;

    const x = Math.max(spineX, cursor[dir] + 12);
    const lastY = -dir * (FIRST + (kids.length - 1) * STEP);
    const lastBusy = kids.reduce((acc, k, j) => (k.state !== "todo" ? j : acc), -1);
    const future = !isPast && i > ci;
    if (lastBusy >= 0 && !future) {
      const busyY = -dir * (FIRST + lastBusy * STEP);
      out.paths.push({ key: `r:${rib.id}:solid`, d: `M${x} 0 V${busyY}`, tone: "rib" });
      if (lastBusy < kids.length - 1) out.paths.push({ key: `r:${rib.id}:dash`, d: `M${x} ${busyY} V${lastY - dir * 26}`, tone: "rib-future" });
    } else {
      out.paths.push({ key: `r:${rib.id}:dash`, d: `M${x} 0 V${lastY - dir * 26}`, tone: isPast ? "rib-past" : "rib-future" });
    }
    kids.forEach((kid, j) => {
      const y = -dir * (FIRST + j * STEP);
      out.vertebrae.push({
        key: `v:${kid.id}`,
        node: kid,
        x,
        y,
        size: "md",
        lane: kid.lane,
        label: { text: kid.title, meta: labels[j]!.meta, muted: kid.state === "done" || future },
      });
      grow(x + 20 + labelW, y);
    });
    const headY = dir === 1 ? lastY - 62 : lastY + 40;
    out.ribHeads.push({ key: `h:${rib.id}`, node: rib, x: x - 24, y: headY, done: countDone(kids), total: kids.length, future });
    grow(x - 24, headY - 10);
    grow(x - 24 + tagW, headY + 30);

    if (twigHost) {
      const j = kids.indexOf(twigHost);
      const vy = -dir * (FIRST + j * STEP);
      const from = x + 20 + textWidth(twigHost.title) + textWidth(labels[j]!.meta ?? "", 11) + 30;
      const tx = x + 20 + labelW + twigGap;
      const span = (twigSteps.length - 1) * TWIG_GAP;
      // Keep every step on this rib's side of the spine.
      let top = vy - span / 2;
      if (dir === 1) top = Math.min(top, -20 - span);
      else top = Math.max(top, 20);
      out.paths.push({ key: `t:${twigHost.id}:h`, d: `M${from} ${vy} H${tx}`, tone: "twig" });
      out.paths.push({ key: `t:${twigHost.id}:v`, d: `M${tx} ${Math.min(top, vy)} V${Math.max(top + span, vy)}`, tone: "twig" });
      twigSteps.forEach((step, k) => {
        const sy = top + k * TWIG_GAP;
        out.paths.push({ key: `t:${step.id}`, d: `M${tx} ${sy} H${tx + 10}`, tone: "twig" });
        out.vertebrae.push({
          key: `s:${step.id}`,
          node: step,
          x: tx + 17,
          y: sy,
          size: "sm",
          lane: step.lane,
          label: { text: step.title, muted: step.state === "done" },
        });
      });
      grow(tx + twigLabelW + 20, top - 30);
      grow(tx, top + span + 10);
    }

    cursor[dir] = x + width;
    spineX = x + 30;
    if (i === ci) {
      nowX = x;
      nowDir = dir;
    }
    if (rib.branches.length) placeBranches(rib.branches, x + 52, (-dir) as Dir);
    if (i === ci && spine.branches.length) placeBranches(spine.branches, x + 52, (-dir) as Dir);
  });

  if (ci >= ribs.length && spine.branches.length) placeBranches(spine.branches, spineX, -1);

  const goalX = Math.max(cursor[1], cursor[-1], spineX) + 36;
  out.goal = { x: goalX, y: 0 };
  const solidTo = nowX ?? (ci >= ribs.length ? goalX : START);
  if (solidTo > HEAD_W + 2) out.paths.unshift({ key: "spine:solid", d: `M${HEAD_W + 2} 0 H${solidTo}`, tone: "spine" });
  if (solidTo < goalX - 12) out.paths.unshift({ key: "spine:future", d: `M${solidTo} 0 H${goalX - 12}`, tone: "spine-future" });
  if (nowX !== null) out.now = { x: nowX, y: nowDir === 1 ? 14 : -36 };
  grow(-10, -60);
  grow(goalX + 70, 60);
  return out;
}
