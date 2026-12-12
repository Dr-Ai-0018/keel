import { t } from "../../lib/i18n";
import { countDone, currentIndex, isFinished, type KeelNode, type KeelTree } from "../model";

export interface CurvePoint {
  x: number;
  y: number;
  /** Tangent angle in degrees, pointing from tail to head. */
  angle: number;
  length: number;
}

export interface RibPart {
  id: string;
  u: number;
  side: -1 | 1;
  x: number;
  y: number;
  angle: number;
  localTransform: string;
  bodyPath: string;
  highlightPath: string;
  jointRx: number;
  jointRy: number;
  opacity: number;
  segmentIndex: number;
}

export interface VertebraPart {
  id: string;
  u: number;
  x: number;
  y: number;
  angle: number;
  scaleX: number;
  scaleY: number;
  spined: boolean;
  segmentIndex: number;
}

export interface LimbPart {
  id: string;
  u: number;
  layer: "back" | "front";
  side: -1 | 1;
  x: number;
  y: number;
  angle: number;
  scale: number;
  opacity: number;
  segmentIndex: number;
}

export type MilestoneStatus = "done" | "current" | "future";

export interface AtlasMilestone {
  id: string;
  tag: string;
  title: string;
  status: MilestoneStatus;
  doneCount: number;
  totalCount: number;
  /** Subtitle shown beneath the milestone title. */
  meta: string;
  /** Anchor point on the spine (done/current) or on the future path (future). */
  x: number;
  y: number;
  angle: number;
  /** Position along the body (0..1) or >1 for future nodes. */
  u: number;
  /** Resolved outer label box after collision avoidance. */
  label: {
    x: number;
    y: number;
    width: number;
    height: number;
    side: -1 | 1;
    /** Point where the leader line meets the label box. */
    attachX: number;
    attachY: number;
  };
}

export interface HeadGeometry {
  x: number;
  y: number;
  angle: number;
  scale: number;
}

export interface PearlGeometry {
  x: number;
  y: number;
  radius: number;
  title: string;
  caption: string;
  labelX: number;
  labelY: number;
  labelAlign: "start" | "middle" | "end";
}

export interface SerpentGeometry {
  viewBox: { width: number; height: number };
  spinePath: string;
  futurePath: string;
  head: HeadGeometry;
  pearl: PearlGeometry;
  ribsFar: RibPart[];
  ribsNear: RibPart[];
  vertebrae: VertebraPart[];
  limbsBack: LimbPart[];
  limbsFront: LimbPart[];
  milestones: AtlasMilestone[];
  segmentCount: number;
  stats: {
    milestoneCount: number;
    taskCount: number;
    ribPairs: number;
    vertebraCount: number;
    bodySpan: number;
  };
}

/**
 * Milestone labels are drawn in viewBox units and the atlas is usually shown a little
 * smaller than 1440 wide (beside the rail), so the type is set a size up.
 */
export const LABEL_TYPE = { title: 14.5, meta: 12.5, height: 48, titleY: 21, metaY: 38.5, goal: 15.5, goalCaption: 13, goalCaptionY: 19 } as const;
const VIEW_W = 1440;
const VIEW_H = 760;
const SEGMENT_COUNT = 10;

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

/** Count direct tasks (or leaf steps if nested) under all milestones to scale dragon length. */
function countTotalTasks(milestones: KeelNode[]): number {
  let total = 0;
  for (const m of milestones) {
    if (m.children.length === 0) {
      total += 1;
    } else {
      total += m.children.length;
    }
  }
  return total;
}

/** Estimate rendered pixel width of a label string (CJK ~13.5px, ASCII ~7.5px at 13px font). */
function estimateTextWidth(text: string, fontSize: number): number {
  let width = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    const isWide =
      (code >= 0x2e80 && code <= 0x9fff) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xff00 && code <= 0xffef);
    width += isWide ? fontSize * 1.02 : fontSize * 0.58;
  }
  return width;
}

function buildCurveSamples(
  startX: number,
  bodySpan: number,
  midY: number,
  waves: number,
  amplitude: number,
  neckLift: number,
  steps = 420,
): { samples: CurvePoint[]; totalLength: number; spinePath: string } {
  const samples: CurvePoint[] = [];
  let totalLength = 0;

  // Choose phase so that at t=1 (neck), sin(phaseEnd) is near -0.55 and slope is gently upward/forward.
  const phaseEnd = -0.32 * Math.PI;
  const raw: { x: number; y: number }[] = [];

  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const x = startX + bodySpan * t;
    // Tail tapers cleanly to small wave, mid-body is fullest, neck calms slightly.
    const tailEnv = 0.22 + 0.78 * smoothstep(0.0, 0.28, t);
    const neckEnv = 1 - 0.34 * Math.pow(Math.max(0, (t - 0.72) / 0.28), 2);
    const waveAngle = (t - 1) * waves * Math.PI * 2 + phaseEnd;
    const waveY = Math.sin(waveAngle) * amplitude * tailEnv * neckEnv;
    // Gentle upward lift at the neck so the dragon holds its head high.
    const liftY = -neckLift * Math.pow(Math.max(0, (t - 0.66) / 0.34), 1.75);
    const y = midY + waveY + liftY;
    raw.push({ x, y });
  }

  for (let i = 0; i <= steps; i++) {
    const curr = raw[i]!;
    const prev = raw[Math.max(0, i - 1)]!;
    const next = raw[Math.min(steps, i + 1)]!;
    if (i > 0) {
      totalLength += Math.hypot(curr.x - prev.x, curr.y - prev.y);
    }
    const dx = next.x - prev.x;
    const dy = next.y - prev.y;
    const angle = (Math.atan2(dy, dx) * 180) / Math.PI;
    samples.push({ x: curr.x, y: curr.y, angle, length: totalLength });
  }

  // Subsample smoothly into an SVG path (every 4th point -> ~105 points, visually exact).
  const pathParts: string[] = [];
  for (let i = 0; i <= steps; i += 4) {
    const pt = samples[i]!;
    pathParts.push(`${i === 0 ? "M" : "L"} ${round2(pt.x)} ${round2(pt.y)}`);
  }
  const lastPt = samples[steps]!;
  if (steps % 4 !== 0) {
    pathParts.push(`L ${round2(lastPt.x)} ${round2(lastPt.y)}`);
  }

  return { samples, totalLength, spinePath: pathParts.join(" ") };
}

function sampleAt(samples: CurvePoint[], totalLength: number, u: number): CurvePoint {
  const clampedU = clamp(u, 0, 1);
  const target = clampedU * totalLength;
  let lo = 0;
  let hi = samples.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (samples[mid]!.length < target) lo = mid + 1;
    else hi = mid;
  }
  if (lo === 0) return samples[0]!;
  const prev = samples[lo - 1]!;
  const curr = samples[lo]!;
  const span = curr.length - prev.length;
  if (span <= 1e-6) return curr;
  const f = (target - prev.length) / span;
  return {
    x: prev.x + (curr.x - prev.x) * f,
    y: prev.y + (curr.y - prev.y) * f,
    angle: prev.angle + (curr.angle - prev.angle) * f,
    length: target,
  };
}

/** Envelope for rib length along body u in [0, 1]: slender tail, full torso, tapered neck. */
function ribEnvelope(u: number, ribScale: number): { len: number; swell: number } {
  const swell = Math.pow(Math.sin(Math.PI * clamp(u / 0.96, 0, 1)), 0.68);
  const tailTaper = clamp((u - 0.015) * 5.6, 0.06, 1);
  const neckTaper = 1 - 0.62 * smoothstep(0.76, 0.96, u);
  // Two gentle fullness swells along the long serpentine torso (rear belly & chest).
  const belly = 26 * Math.exp(-Math.pow((u - 0.36) / 0.19, 2));
  const chest = 32 * Math.exp(-Math.pow((u - 0.67) / 0.14, 2));
  const len = (17 + belly + chest) * tailTaper * neckTaper * ribScale;
  return { len, swell };
}

function buildRibs(
  samples: CurvePoint[],
  totalLength: number,
  pairCount: number,
  ribScale: number,
): { ribsFar: RibPart[]; ribsNear: RibPart[] } {
  const ribsFar: RibPart[] = [];
  const ribsNear: RibPart[] = [];
  const uStart = 0.04;
  const uEnd = 0.945;

  for (let i = 0; i < pairCount; i++) {
    const ratio = pairCount <= 1 ? 0.5 : i / (pairCount - 1);
    const u = uStart + ratio * (uEnd - uStart);
    const pt = sampleAt(samples, totalLength, u);
    const { len, swell } = ribEnvelope(u, ribScale);
    const rhythm = 1 + 0.095 * Math.sin(i * 1.53) + 0.042 * Math.cos(i * 0.76);
    const segmentIndex = Math.min(SEGMENT_COUNT - 1, Math.floor(u * SEGMENT_COUNT));

    for (const side of [-1, 1] as const) {
      const l = len * rhythm * (side === -1 ? 0.85 : 1);
      const w = (2.6 + 1.8 * swell) * ribScale;
      const localTransform = `translate(${side === -1 ? -6 : 0} 0) rotate(${side === -1 ? -5 : 2}) scale(1 ${side})`;
      const broad = (9 + len * 0.12) * (1 + 0.035 * Math.sin(i * 0.8));

      const bodyPath =
        `M -3 3 C ${round2(broad * 0.45)} ${round2(l * 0.11)} ${round2(broad)} ${round2(l * 0.34)} ${round2(broad * 0.92)} ${round2(l * 0.57)} ` +
        `C ${round2(broad * 0.8)} ${round2(l * 0.84)} 4 ${round2(l * 1.04)} -11 ${round2(l * 0.98)} ` +
        `C -20 ${round2(l * 0.95)} -25 ${round2(l * 0.81)} -27 ${round2(l * 0.68)} ` +
        `C -21 ${round2(l * 0.83)} -17 ${round2(l * 0.9)} -9 ${round2(l * 0.9)} ` +
        `C 4 ${round2(l * 0.91)} ${round2(broad * 0.61)} ${round2(l * 0.72)} ${round2(broad * 0.64)} ${round2(l * 0.51)} ` +
        `C ${round2(broad * 0.64)} ${round2(l * 0.29)} 5 ${round2(l * 0.14)} -5 10 Z`;

      const highlightPath =
        `M 0 8 C ${round2(broad * 0.62)} ${round2(l * 0.19)} ${round2(broad * 0.9)} ${round2(l * 0.6)} ` +
        `4 ${round2(l * 0.86)} Q -8 ${round2(l * 1.0)} -20 ${round2(l * 0.85)}`;

      const part: RibPart = {
        id: `rib-${side === -1 ? "f" : "n"}-${i}`,
        u,
        side,
        x: round2(pt.x),
        y: round2(pt.y),
        angle: round2(pt.angle),
        localTransform,
        bodyPath,
        highlightPath,
        jointRx: round2(w),
        jointRy: round2(w * 1.22),
        opacity: side === -1 ? 0.85 : 0.98,
        segmentIndex,
      };
      if (side === -1) ribsFar.push(part);
      else ribsNear.push(part);
    }
  }

  return { ribsFar, ribsNear };
}

function buildVertebrae(
  samples: CurvePoint[],
  totalLength: number,
  count: number,
  boneScale: number,
): VertebraPart[] {
  const out: VertebraPart[] = [];
  const uStart = 0.008;
  const uEnd = 0.985;

  for (let i = 0; i < count; i++) {
    const ratio = count <= 1 ? 0.5 : i / (count - 1);
    const u = uStart + ratio * (uEnd - uStart);
    const pt = sampleAt(samples, totalLength, u);
    // Tail thin -> torso fuller -> neck gently tapers before skull.
    const tailGrow = Math.min(1, 0.18 + u * 4.8);
    const neckTaper = u > 0.78 ? 1 - (u - 0.78) * 1.25 : 1;
    const t = tailGrow * neckTaper * boneScale;
    const wide = (7.4 + 2.1 * Math.sin(u * Math.PI)) * (1 + 0.11 * Math.sin(i * 0.71)) * t;
    const scaleX = t * (1 + 0.07 * Math.cos(i * 0.6));
    const scaleY = wide / 9;
    const segmentIndex = Math.min(SEGMENT_COUNT - 1, Math.floor(u * SEGMENT_COUNT));

    out.push({
      id: `v-${i}`,
      u,
      x: round2(pt.x),
      y: round2(pt.y),
      angle: round2(pt.angle),
      scaleX: round2(scaleX),
      scaleY: round2(scaleY),
      spined: i % 4 === 0,
      segmentIndex,
    });
  }
  return out;
}

function buildLimbs(
  samples: CurvePoint[],
  totalLength: number,
  boneScale: number,
): { limbsBack: LimbPart[]; limbsFront: LimbPart[] } {
  // Slender Eastern dragon limbs tucked along the serpentine body (not bulky lizard legs).
  const specs: Array<{ id: string; u: number; layer: "back" | "front"; side: -1 | 1; scale: number; opacity: number }> = [
    { id: "limb-rear-far", u: 0.30, layer: "back", side: -1, scale: 0.42 * boneScale, opacity: 0.68 },
    { id: "limb-front-far", u: 0.71, layer: "back", side: -1, scale: 0.46 * boneScale, opacity: 0.72 },
    { id: "limb-rear-near", u: 0.35, layer: "front", side: 1, scale: 0.48 * boneScale, opacity: 0.94 },
    { id: "limb-front-near", u: 0.77, layer: "front", side: 1, scale: 0.54 * boneScale, opacity: 0.98 },
  ];

  const limbsBack: LimbPart[] = [];
  const limbsFront: LimbPart[] = [];

  for (const spec of specs) {
    const pt = sampleAt(samples, totalLength, spec.u);
    const segmentIndex = Math.min(SEGMENT_COUNT - 1, Math.floor(spec.u * SEGMENT_COUNT));
    const limb: LimbPart = {
      id: spec.id,
      u: spec.u,
      layer: spec.layer,
      side: spec.side,
      x: round2(pt.x),
      y: round2(pt.y),
      angle: round2(pt.angle),
      scale: round2(spec.scale),
      opacity: spec.opacity,
      segmentIndex,
    };
    if (spec.layer === "back") limbsBack.push(limb);
    else limbsFront.push(limb);
  }
  return { limbsBack, limbsFront };
}

interface LabelBox {
  index: number;
  anchorX: number;
  anchorY: number;
  x: number;
  y: number;
  width: number;
  height: number;
  side: -1 | 1;
}

function resolveLabelCollisions(
  boxes: LabelBox[],
  bounds: { minX: number; maxX: number; minY: number; maxY: number },
  spineBand: (x: number) => { top: number; bottom: number },
): void {
  const gapX = 12;
  const gapY = 10;

  // Separate top (-1) and bottom (+1) lanes and solve overlaps deterministically.
  for (const side of [-1, 1] as const) {
    const lane = boxes.filter((b) => b.side === side).sort((a, b) => a.anchorX - b.anchorX);
    if (lane.length === 0) continue;

    // Step 1: Ensure every label clears the dragon spine/ribs envelope vertically.
    for (const box of lane) {
      const band = spineBand(box.x + box.width / 2);
      if (side === -1) {
        box.y = Math.min(box.y, band.top - box.height - 14);
      } else {
        box.y = Math.max(box.y, band.bottom + 14);
      }
      box.x = clamp(box.x, bounds.minX, bounds.maxX - box.width);
      box.y = clamp(box.y, bounds.minY, bounds.maxY - box.height);
    }

    // Step 2: Iterative relaxation — nudge horizontally first; if still tight, stagger vertically.
    for (let iter = 0; iter < 14; iter++) {
      let moved = false;
      for (let i = 0; i < lane.length; i++) {
        for (let j = i + 1; j < lane.length; j++) {
          const a = lane[i]!;
          const b = lane[j]!;
          const overlapX = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x) + gapX;
          const overlapY = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y) + gapY;

          if (overlapX > 0 && overlapY > 0) {
            moved = true;
            // Try gentle horizontal separation if there is room.
            const pushX = Math.min(overlapX * 0.52, 22);
            const nextAx = clamp(a.x - pushX, bounds.minX, bounds.maxX - a.width);
            const nextBx = clamp(b.x + pushX, bounds.minX, bounds.maxX - b.width);
            const gainedX = (a.x - nextAx) + (nextBx - b.x);
            a.x = nextAx;
            b.x = nextBx;

            // If still overlapping horizontally after push, stagger one box further outward vertically.
            const remOverlapX = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x) + gapX;
            if (remOverlapX > 0 && gainedX < overlapX * 0.9) {
              const stepY = overlapY * 0.65;
              // Alternate which box steps outward so rows form a clean two-tier stair.
              const target = j % 2 === 1 ? b : a;
              const nextY = target.y + side * stepY;
              const clampedY = clamp(nextY, bounds.minY, bounds.maxY - target.height);
              if (Math.abs(clampedY - target.y) > 0.5) {
                target.y = clampedY;
              } else {
                const other = target === b ? a : b;
                other.y = clamp(other.y + side * stepY, bounds.minY, bounds.maxY - other.height);
              }
            }
          }
        }
      }
      if (!moved) break;
    }

    // Final safety clamp.
    for (const box of lane) {
      box.x = clamp(box.x, bounds.minX, bounds.maxX - box.width);
      box.y = clamp(box.y, bounds.minY, bounds.maxY - box.height);
    }
  }
}

export function buildSerpentGeometry(tree: KeelTree): SerpentGeometry {
  const milestones = tree.root.children;
  const milestoneCount = milestones.length;
  const taskCount = countTotalTasks(milestones);
  const curIdx = currentIndex(tree.root);

  const futureCount = Math.max(0, milestoneCount - curIdx - 1);
  const allDone = milestoneCount > 0 && curIdx >= milestoneCount;

  // Body length, wave count, and bone density scale with task count and milestone count,
  // bounded so 3, 7, and 12 milestones all sit gracefully inside 1440x760.
  const complexity = clamp((taskCount - 6) / 48, 0, 1);
  const mFactor = clamp((milestoneCount - 3) / 10, 0, 1);
  const lengthFactor = clamp(complexity * 0.62 + mFactor * 0.38, 0, 1);

  // Reserve space on the right for the head, future dotted trail, and pearl + right-side goal label.
  const headReach = 142;
  const futureTrailLen =
    futureCount > 0
      ? clamp(135 + futureCount * 42, 175, 290)
      : allDone
        ? 115
        : 150;
  const pearlLabelWidth = Math.ceil(
    Math.max(estimateTextWidth(tree.goal.title, LABEL_TYPE.goal), estimateTextWidth(tree.goal.caption, LABEL_TYPE.goalCaption)) + 34,
  );
  const pearlRightMargin = clamp(pearlLabelWidth + 24, 128, 195);

  const maxAllowedBodySpan = VIEW_W - 72 - headReach - futureTrailLen - pearlRightMargin;
  const desiredBodySpan = 560 + lengthFactor * 410;
  const bodySpan = Math.min(desiredBodySpan, Math.max(450, maxAllowedBodySpan));

  // Center the entire composition (tail -> head -> future trail -> pearl + goal label) horizontally.
  const totalCompositionWidth = bodySpan + headReach * 0.65 + futureTrailLen + pearlRightMargin * 0.65;
  const startX = clamp((VIEW_W - totalCompositionWidth) * 0.5, 52, 210);

  // Waves & amplitude scale smoothly with length.
  const waves = 1.28 + lengthFactor * 1.12; // ~1.3 waves for 3 milestones, ~2.4 waves for 12
  const amplitude = 62 + lengthFactor * 20;
  const neckLift = 26 + lengthFactor * 10;
  const midY = 390;

  const { samples, totalLength, spinePath } = buildCurveSamples(
    startX,
    bodySpan,
    midY,
    waves,
    amplitude,
    neckLift,
  );

  // Rib pairs and vertebra count scale with task count (with clean bounds).
  const ribPairs = Math.round(clamp(22 + taskCount * 0.85, 24, 58));
  const vertebraCount = Math.round(clamp(68 + taskCount * 2.1, 72, 156));
  const boneScale = clamp(0.86 + (1 - lengthFactor) * 0.14, 0.84, 1.0);
  const ribScale = clamp(0.86 + (1 - lengthFactor) * 0.12, 0.84, 1.0);

  const { ribsFar, ribsNear } = buildRibs(samples, totalLength, ribPairs, ribScale);
  const vertebrae = buildVertebrae(samples, totalLength, vertebraCount, boneScale);
  const { limbsBack, limbsFront } = buildLimbs(samples, totalLength, boneScale);

  // Head sits at the end of the body ("now").
  const headAnchor = sampleAt(samples, totalLength, 1.0);
  const headAngle = clamp(headAnchor.angle, -24, 14);
  const headScale = round2(0.74 * boneScale);
  const head: HeadGeometry = {
    x: round2(headAnchor.x),
    y: round2(headAnchor.y),
    angle: round2(headAngle),
    scale: headScale,
  };

  // Compute nose tip in world coordinates to start the future dotted trail cleanly ahead of the Canggu snout.
  const rad = (head.angle * Math.PI) / 180;
  const noseOffset = 166 * head.scale;
  const noseX = head.x + Math.cos(rad) * noseOffset;
  const noseY = head.y + Math.sin(rad) * noseOffset;

  // Pearl sits ahead of the head, slightly elevated so the dragon gazes toward it.
  const pearlX = round2(clamp(noseX + futureTrailLen, head.x + 155, VIEW_W - pearlRightMargin));
  const pearlY = round2(clamp(midY - 34, 250, 440));
  const pearlRadius = 14;

  // Smooth cubic curve from dragon's nose to the pearl.
  const trailSpanX = pearlX - noseX;
  const cp1x = noseX + trailSpanX * 0.36;
  const cp1y = noseY + Math.sin(rad) * trailSpanX * 0.22 - 12;
  const cp2x = noseX + trailSpanX * 0.68;
  const cp2y = pearlY - 10;

  const trailPointAt = (t: number) => {
    const s = 1 - t;
    const x = s * s * s * noseX + 3 * s * s * t * cp1x + 3 * s * t * t * cp2x + t * t * t * pearlX;
    const y = s * s * s * noseY + 3 * s * s * t * cp1y + 3 * s * t * t * cp2y + t * t * t * pearlY;
    const dx = 3 * s * s * (cp1x - noseX) + 6 * s * t * (cp2x - cp1x) + 3 * t * t * (pearlX - cp2x);
    const dy = 3 * s * s * (cp1y - noseY) + 6 * s * t * (cp2y - cp1y) + 3 * t * t * (pearlY - cp2y);
    return { x, y, angle: (Math.atan2(dy, dx) * 180) / Math.PI };
  };

  const futurePath = `M ${round2(noseX)} ${round2(noseY)} C ${round2(cp1x)} ${round2(cp1y)} ${round2(cp2x)} ${round2(cp2y)} ${round2(pearlX)} ${round2(pearlY)}`;

  const pearl: PearlGeometry = {
    x: pearlX,
    y: pearlY,
    radius: pearlRadius,
    title: tree.goal.title,
    caption: tree.goal.caption,
    labelX: round2(pearlX + pearlRadius * 2.2 + 8),
    labelY: round2(pearlY - 3),
    labelAlign: "start",
  };

  // Map milestones onto body (done + current) and future trail (not started).
  const doneIndices: number[] = [];
  const futureIndices: number[] = [];
  let currentMilestoneIdx = -1;

  milestones.forEach((m, i) => {
    if (i < curIdx || (allDone && isFinished(m))) {
      doneIndices.push(i);
    } else if (i === curIdx) {
      currentMilestoneIdx = i;
    } else {
      futureIndices.push(i);
    }
  });

  // If all milestones are done, treat the last done milestone as sitting at the neck (still status "done").
  const rawMilestones: Array<{
    node: KeelNode;
    status: MilestoneStatus;
    x: number;
    y: number;
    angle: number;
    u: number;
    preferredSide: -1 | 1;
  }> = [];

  const doneStartU = 0.09;
  const doneEndU = currentMilestoneIdx !== -1 ? 0.78 : 0.90;

  doneIndices.forEach((mIdx, pos) => {
    const node = milestones[mIdx]!;
    const u =
      doneIndices.length === 1
        ? (doneStartU + doneEndU) * 0.5
        : doneStartU + (pos / (doneIndices.length - 1)) * (doneEndU - doneStartU);
    const pt = sampleAt(samples, totalLength, u);
    rawMilestones.push({
      node,
      status: "done",
      x: round2(pt.x),
      y: round2(pt.y),
      angle: round2(pt.angle),
      u,
      preferredSide: pos % 2 === 0 ? -1 : 1,
    });
  });

  if (currentMilestoneIdx !== -1) {
    const node = milestones[currentMilestoneIdx]!;
    // Current milestone sits at the neck, right behind the dragon head ("now").
    const u = 0.935;
    const pt = sampleAt(samples, totalLength, u);
    rawMilestones.push({
      node,
      status: "current",
      x: round2(pt.x),
      y: round2(pt.y),
      angle: round2(pt.angle),
      u,
      preferredSide: -1,
    });
  }

  futureIndices.forEach((mIdx, pos) => {
    const node = milestones[mIdx]!;
    const t = (pos + 1) / (futureIndices.length + 1);
    const pt = trailPointAt(t);
    rawMilestones.push({
      node,
      status: "future",
      x: round2(pt.x),
      y: round2(pt.y),
      angle: round2(pt.angle),
      u: 1 + t,
      preferredSide: pos % 2 === 0 ? 1 : -1,
    });
  });

  // Prepare label boxes and run collision avoidance.
  const labelBoxes: LabelBox[] = rawMilestones.map((item, idx) => {
    const tag = item.node.tag ?? `M${idx + 1}`;
    const titleLine = `${tag} ${item.node.title}`;
    const total = item.node.children.length;
    const done = countDone(item.node.children);
    const meta =
      item.status === "done"
        ? total > 0
          ? `${t("status.completed")} · ${done} / ${total}`
          : t("status.completed")
        : item.status === "current"
          ? total > 0
            ? `${t("keelRail.inProgress")} · ${done} / ${total}`
            : t("keelRail.inProgress")
          : total > 0
            ? `${t("atlas.future")} · ${done} / ${total}`
            : t("atlas.future");

    const w = Math.ceil(Math.max(estimateTextWidth(titleLine, LABEL_TYPE.title), estimateTextWidth(meta, LABEL_TYPE.meta)) + 22);
    const h = LABEL_TYPE.height;
    const offsetDist = item.status === "future" ? 64 : item.status === "current" ? 132 : 98;
    const side = item.preferredSide;
    // Nudge the current neck label slightly left so the antlers sweep cleanly beside it.
    const initX = item.status === "current" ? item.x - w * 0.68 : item.x - w / 2;

    return {
      index: idx,
      anchorX: item.x,
      anchorY: item.y,
      x: initX,
      y: side === -1 ? item.y - offsetDist - h : item.y + offsetDist,
      width: w,
      height: h,
      side,
    };
  });

  // Compute approximate vertical band of the dragon body + antlers + head at any x so labels stay clear.
  const spineBand = (x: number): { top: number; bottom: number } => {
    // Check if near head & sweeping antlers.
    if (x >= head.x - 105 * head.scale && x <= head.x + 155 * head.scale) {
      return { top: head.y - 134 * head.scale, bottom: head.y + 82 * head.scale };
    }
    // Check if on future trail.
    if (x > head.x + 155 * head.scale) {
      const t = clamp((x - noseX) / Math.max(1, pearlX - noseX), 0, 1);
      const pt = trailPointAt(t);
      return { top: pt.y - 34, bottom: pt.y + 34 };
    }
    // Along body curve: find closest sample by x.
    const t = clamp((x - startX) / Math.max(1, bodySpan), 0, 1);
    const pt = sampleAt(samples, totalLength, t);
    const { len } = ribEnvelope(t, ribScale);
    // Extra breathing room around limb zones (rear ~0.32, front ~0.74).
    const nearLimb =
      Math.exp(-Math.pow((t - 0.32) / 0.08, 2)) + Math.exp(-Math.pow((t - 0.74) / 0.08, 2));
    const halfSpan = Math.max(30, len + 26 + nearLimb * 22);
    return { top: pt.y - halfSpan, bottom: pt.y + halfSpan };
  };

  resolveLabelCollisions(
    labelBoxes,
    { minX: 20, maxX: Math.min(VIEW_W - 20, pearlX - 24), minY: 20, maxY: VIEW_H - 20 },
    spineBand,
  );

  const atlasMilestones: AtlasMilestone[] = rawMilestones.map((item, idx) => {
    const box = labelBoxes[idx]!;
    const tag = item.node.tag ?? `M${idx + 1}`;
    const total = item.node.children.length;
    const done = countDone(item.node.children);
    const meta =
      item.status === "done"
        ? total > 0
          ? `${t("status.completed")} · ${done} / ${total}`
          : t("status.completed")
        : item.status === "current"
          ? total > 0
            ? `${t("keelRail.inProgress")} · ${done} / ${total}`
            : t("keelRail.inProgress")
          : total > 0
            ? `${t("atlas.future")} · ${done} / ${total}`
            : t("atlas.future");

    const attachX = clamp(item.x, box.x + 14, box.x + box.width - 14);
    const attachY = box.side === -1 ? box.y + box.height : box.y;

    return {
      id: item.node.id,
      tag,
      title: item.node.title,
      status: item.status,
      doneCount: done,
      totalCount: total,
      meta,
      x: item.x,
      y: item.y,
      angle: item.angle,
      u: item.u,
      label: {
        x: round2(box.x),
        y: round2(box.y),
        width: round2(box.width),
        height: round2(box.height),
        side: box.side,
        attachX: round2(attachX),
        attachY: round2(attachY),
      },
    };
  });

  return {
    viewBox: { width: VIEW_W, height: VIEW_H },
    spinePath,
    futurePath,
    head,
    pearl,
    ribsFar,
    ribsNear,
    vertebrae,
    limbsBack,
    limbsFront,
    milestones: atlasMilestones,
    segmentCount: SEGMENT_COUNT,
    stats: {
      milestoneCount,
      taskCount,
      ribPairs,
      vertebraCount,
      bodySpan: round2(bodySpan),
    },
  };
}
