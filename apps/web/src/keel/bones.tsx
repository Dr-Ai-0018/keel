import { motion } from "motion/react";
import { SKULL, TAIL_W, type LPath, type Tone } from "./layout";

/** The head is drawn about 172 long (back of skull −24 to snout 148) and scaled to the skull length the layout reserves. */
const HEAD_SCALE = SKULL / 172;

/**
 * The bone pen: how the keel's parts are drawn. Layout decides where a bone goes;
 * this file decides what a bone looks like — shaded bone faces with an ink outline,
 * vertebrae as faceted plates, a skull, a pearl. Ids are prefixed per instance.
 */

const LINE = "var(--color-bone-line)";

/** One colour per lane, shared by the drawing, its end marks and the legend. */
export const LANE_COLOR = { main: "var(--color-ink)", side: "var(--color-side)", experiment: "var(--color-experiment)" } as const;

export function BoneDefs({ id }: { id: string }) {
  return (
    <defs>
      <linearGradient id={`${id}-bone`} x1="0" y1="0" x2=".25" y2="1">
        <stop stopColor="var(--color-surface)" />
        <stop offset=".45" stopColor="var(--color-bone)" />
        <stop offset=".78" stopColor="var(--color-bone-shade)" />
        <stop offset="1" stopColor="var(--color-bone-deep)" />
      </linearGradient>
      <linearGradient id={`${id}-rib`} x1="0" y1="0" x2="1" y2=".4">
        <stop stopColor="var(--color-bone-deep)" />
        <stop offset=".35" stopColor="var(--color-bone-shade)" />
        <stop offset=".66" stopColor="var(--color-surface)" />
        <stop offset="1" stopColor="var(--color-bone-shade)" />
      </linearGradient>
      <linearGradient id={`${id}-skull`} x1="0" y1="0" x2=".6" y2="1">
        <stop stopColor="var(--color-surface)" />
        <stop offset=".5" stopColor="var(--color-bone)" />
        <stop offset=".85" stopColor="var(--color-bone-shade)" />
        <stop offset="1" stopColor="var(--color-bone-deep)" />
      </linearGradient>
      <linearGradient id={`${id}-horn`} x1="1" y1="1" x2="0" y2="0">
        <stop stopColor="var(--color-bone)" />
        <stop offset=".5" stopColor="var(--color-bone-shade)" />
        <stop offset="1" stopColor="var(--color-bone-deep)" />
      </linearGradient>
      <radialGradient id={`${id}-pearl`} cx=".38" cy=".34" r=".75">
        <stop stopColor="var(--color-surface)" />
        <stop offset=".55" stopColor="var(--color-intent-soft)" />
        <stop offset="1" stopColor="color-mix(in srgb, var(--color-intent) 45%, white)" />
      </radialGradient>
      <filter id={`${id}-soft`} x="-10%" y="-200%" width="120%" height="500%">
        <feGaussianBlur stdDeviation="4" />
      </filter>
      <filter id={`${id}-glow`} x="-150%" y="-150%" width="400%" height="400%">
        <feGaussianBlur stdDeviation="7" />
      </filter>
    </defs>
  );
}

/** Outline colour per tone: walked bones are ink, planned ones and the lanes off the keel grey. */
const EDGE: Record<Tone, string> = {
  "rib-done": LINE,
  rib: LINE,
  "rib-plan": "var(--color-ink-3)",
  "spine-future": "var(--color-ink-3)",
  side: LANE_COLOR.side,
  "side-plan": LANE_COLOR.side,
  experiment: LANE_COLOR.experiment,
};

/** SVG attributes for one laid-out path. */
export function boneLook(p: LPath, id: string): React.SVGProps<SVGPathElement> {
  const edge = EDGE[p.tone];
  const planned = p.tone === "rib-plan" || p.tone === "side-plan" || p.tone === "spine-future";
  if (!p.bone)
    return {
      fill: "none",
      stroke: edge,
      strokeWidth: p.depth <= 1 ? 2.2 : 1.4,
      strokeDasharray: planned || p.tone === "experiment" ? "5 4" : undefined,
      strokeLinecap: "round",
      opacity: p.tone === "rib-done" ? 0.7 : 1,
    };
  // Fine bones (spurs, forks) are too thin to shade: solid ink.
  if (p.depth >= 3) return { fill: planned ? "var(--color-ink-3)" : p.tone === "rib" ? edge : "var(--color-ink-2)", opacity: planned ? 0.5 : 0.85 };
  if (planned)
    return { fill: "var(--color-surface)", fillOpacity: 0.7, stroke: edge, strokeWidth: 1, strokeDasharray: "3 3", strokeLinejoin: "round", opacity: 0.8 };
  return {
    fill: `url(#${id}-${p.depth === 1 ? "bone" : "rib"})`,
    stroke: edge,
    strokeWidth: 0.9,
    // Walked bones recede a little; the stage at work stands out.
    opacity: p.tone === "rib-done" ? 0.78 : 1,
    strokeLinejoin: "round",
  };
}

/** One vertebra: a faceted plate, light on top and shadowed below, with a knob. */
function Plate({ x, y, s, a = 0, i, id }: { x: number; y: number; s: number; a?: number; i: number; id: string }) {
  const asym = (i % 3) - 1;
  const facet = ((i * 7) % 5) * 0.4;
  return (
    <g transform={`translate(${x} ${y}) rotate(${a}) scale(${s})`}>
      <path
        d={`M-9 -5 L-6 ${-9 - asym} L-2 -6 L4 -7 L7 ${-11 + facet} L10 -7 L6 -2 L9 3 L5 ${7 + asym} L1 6 L-2 ${11 - facet} L-6 7 L-9 3 L-6 -1 Z`}
        fill={`url(#${id}-bone)`}
        stroke={LINE}
        strokeWidth={1.1 / Math.max(0.5, s)}
        strokeLinejoin="round"
      />
      <path d="M-6 -4 L4 -5 L6 1 L2 5 L-5 3 Z" fill="var(--color-bone)" stroke="var(--color-bone-shade)" strokeWidth={0.6} />
      <path d={`M-8 2 L-5 6 L-2 5 L1 8 L4 5 L8 2 L5 ${7 + asym} L1 6 L-2 ${11 - facet} L-6 7 Z`} fill="var(--color-bone-deep)" opacity={0.75} />
      <path d="M-6 -7 L-2 -5 L4 -6" stroke="var(--color-surface)" strokeWidth={1.1} fill="none" />
      {i % 4 === 0 && <path d="M-2 -2 L2 -3 L1 1 L-2 2 Z" fill="var(--color-bone-deep)" />}
    </g>
  );
}

/**
 * A link of the spine: an hourglass centrum, lit on top. Every fourth carries small
 * wings, so the chain has a beat instead of reading as a zipper.
 */
function Link({ x, y, s, a = 0, i, id }: { x: number; y: number; s: number; a?: number; i: number; id: string }) {
  const winged = i % 4 === 0;
  const d = winged
    ? "M-8-5 Q-13-8-10-12 L-4-11 Q0-16 5-11 L10-12 Q12-7 8-5 L6-1 L8 5 Q5 12 0 11 Q-7 12-8 5 L-6 0Z"
    : "M-7-5 C-8-9-4-12 0-12 C4-12 7-9 7-5 L5-1 L7 5 Q6 11 0 12 Q-6 11-7 5 L-5 0Z";
  return (
    <g transform={`translate(${x} ${y}) rotate(${a}) scale(${s * (1 + 0.06 * Math.cos(i * 0.6))} ${s})`}>
      <path d={d} fill={`url(#${id}-bone)`} stroke={LINE} strokeWidth={0.8 / Math.max(0.5, s)} strokeLinejoin="round" />
      <path d="M-4-6 Q0-9 4-6 L3 4 Q0 7-3 4Z" fill="var(--color-bone-deep)" opacity={0.45} />
      <path d="M-5-6 L-3-9 L1-10" fill="none" stroke="var(--color-surface)" strokeWidth={1.1} />
    </g>
  );
}

/** A direction's vertebra on the spine: bigger than its neighbours, the root of its spine and rib. */
export function KeyVertebra({ x, y, id }: { x: number; y: number; id: string }) {
  return <Plate x={x} y={y} s={1.4} i={0} id={id} />;
}

/** A knuckle where a finer rib leaves its rib. */
export function Knuckle({ x, y, r }: { x: number; y: number; r: number }) {
  return <ellipse cx={x} cy={y} rx={r * 1.3} ry={r * 1.1} fill="var(--color-bone)" stroke={LINE} strokeWidth={0.9} />;
}

type P2 = [number, number];
function cubic(a: P2, b: P2, c: P2, d: P2, t: number): { x: number; y: number; a: number } {
  const s = 1 - t;
  const x = s * s * s * a[0] + 3 * s * s * t * b[0] + 3 * s * t * t * c[0] + t * t * t * d[0];
  const y = s * s * s * a[1] + 3 * s * s * t * b[1] + 3 * s * t * t * c[1] + t * t * t * d[1];
  const dx = 3 * s * s * (b[0] - a[0]) + 6 * s * t * (c[0] - b[0]) + 3 * t * t * (d[0] - c[0]);
  const dy = 3 * s * s * (b[1] - a[1]) + 6 * s * t * (c[1] - b[1]) + 3 * t * t * (d[1] - c[1]);
  return { x, y, a: (Math.atan2(dy, dx) * 180) / Math.PI };
}

/**
 * The spine: a tail of shrinking vertebrae curling out of the intent card, then a
 * chain of plates that grows toward the head — the further the work has come, the
 * stronger the body. Ahead of the head, the way to the pearl is faint, unformed bone.
 */
export function Spine({ from, solidTo, to, head, id }: { from: number; solidTo: number; to: number; head: number; id: string }) {
  const body = from + TAIL_W;
  const span = Math.max(1, solidTo - body);
  const t = (x: number) => Math.min(1, Math.max(0, (x - body) / span));
  const plates: number[] = [];
  for (let x = body + 6; x < solidTo - 4; x += 13) plates.push(x);
  const ahead: number[] = [];
  const start = Number.isNaN(head) ? solidTo : head + SKULL + 14;
  for (let x = start + 8; x < to - 22; x += 14) ahead.push(x);
  // The tail: two curves from the body back to the card, vertebrae shrinking as they go.
  const c1: [P2, P2, P2, P2] = [[body, 0], [body - 16, 0], [body - 22, 7], [body - 36, 6]];
  const c2: [P2, P2, P2, P2] = [[body - 36, 6], [body - 48, 5], [from + 12, -4], [from + 4, -3]];
  const tail: Array<{ x: number; y: number; a: number; s: number }> = [];
  for (let k = 0; k < 9; k++) {
    const u = k / 9;
    const q = u < 0.5 ? cubic(...c1, u * 2) : cubic(...c2, (u - 0.5) * 2);
    tail.push({ ...q, a: q.a + 180, s: 0.5 - u * 0.32 });
  }
  return (
    <g>
      {/* a soft shadow under the body gives it weight */}
      {solidTo > body + 2 && (
        <path d={`M${body} 9 L${solidTo} 11`} stroke="var(--color-bone-deep)" strokeWidth={10} strokeLinecap="round" opacity={0.16} filter={`url(#${id}-soft)`} />
      )}
      {ahead.map((x, i) => (
        <ellipse key={x} cx={x} cy={0} rx={3.4} ry={i % 2 ? 2.4 : 2.8} fill="none" stroke="var(--color-ink-3)" strokeWidth={1} strokeDasharray="2 2" opacity={0.55} />
      ))}
      {/* a tuft at the tip of the tail */}
      <path
        d={`M${from + 8} -3 C${from + 2} -12 ${from - 6} -16 ${from - 14} -14 C${from - 8} -10 ${from - 6} -4 ${from + 2} 1 Z`}
        fill={`url(#${id}-rib)`}
        stroke={LINE}
        strokeWidth={0.8}
      />
      {/* the cord under the plates, so the chain reads as one body */}
      <path
        d={`M${from + 4} -3 C${from + 12} -4,${body - 48} 5,${body - 36} 6 C${body - 22} 7,${body - 16} 0,${body} 0 L${solidTo} 0`}
        fill="none"
        stroke={LINE}
        strokeWidth={2}
        strokeLinecap="round"
        opacity={0.55}
      />
      {/* links appear from the tail to the head, once, when the keel first shows */}
      {tail.map((q, k) => (
        <g key={`t${k}`} className="keel-link" style={{ animationDelay: `${(8 - k) * 18}ms` }}>
          <Link x={q.x} y={q.y} s={q.s} a={q.a} i={k + 1} id={id} />
        </g>
      ))}
      {plates.map((x, i) => (
        <g key={x} className="keel-link" style={{ animationDelay: `${160 + Math.min(i, 120) * 9}ms` }}>
          <Link x={x} y={0} s={0.55 + 0.5 * t(x)} i={i} id={id} />
        </g>
      ))}
    </g>
  );
}

/**
 * The head at "now": an angular skull with antlers raised high, a second horn swept
 * back along the jaw, a heavy brow over a lit eye, and bared teeth — it should
 * look like it rules the keel. Drawn in its own frame and scaled to SKULL.
 */
export function DragonHead({ x, transition, id }: { x: number; transition: object; id: string }) {
  if (Number.isNaN(x)) return null;
  const skull = `url(#${id}-skull)`;
  return (
    <motion.g initial={false} animate={{ x }} transition={transition}>
      <g transform={`translate(${SKULL * 0.147} 2) scale(${HEAD_SCALE})`} strokeLinejoin="round">
        <g fill="var(--color-bone-shade)" stroke={LINE} strokeWidth={1}>
          <path d="M-20-10 L-52-22 L-40-10 L-62-6 L-38 2 L-56 12 L-22 8Z" />
        </g>
        <g fill={`url(#${id}-horn)`} stroke={LINE} strokeWidth={1.1}>
          <path d="M-5-22 C-35-53-61-79-87-88 C-112-97-129-103-139-122 C-112-111-89-117-70-105 C-49-93-32-60 8-39Z" />
          <path d="M-66-93 C-70-112-71-124-62-143 C-62-126-53-113-43-107Z" />
          <path d="M-103-108 C-116-120-123-134-119-151 C-111-134-103-130-92-122Z" />
          <path d="M-15 25 C-44 52-67 54-89 49 C-110 45-124 47-138 57 C-133 36-117 29-92 33 C-69 38-47 26-19 10Z" />
          <path d="M-91 38 C-105 22-109 8-101-8 C-101 13-86 20-76 27Z" />
        </g>
        <path d="M-11-31 C-35-43-45-43-65-38 Q-42-29-28-12Z" fill="var(--color-bone-deep)" stroke={LINE} />
        <path d="M-15 21 Q-45 18-62 33 Q-33 34-21 42Z" fill="var(--color-bone-shade)" stroke={LINE} />
        <path
          d="M-24-19 C-22-38 2-46 26-41 L44-29 L64-27 L84-18 L106-17 L128-13 L143 0 L148 15 L144 30 L130 35 L104 29 L83 22 L65 28 L40 32 L24 42 L2 34 L-18 19Z"
          fill={skull}
          stroke={LINE}
          strokeWidth={1.8}
        />
        <path d="M-22-15 L1-28 L24-29 L45-17 L61-13 L81-15 L110-11 L130-4 L136 6 L111 8 L88 7 L58 4 L37-3 L20-11 L-1-7Z" fill="var(--color-surface)" opacity={0.85} />
        {/* the eye socket, lit: this is where the work is */}
        <path d="M-13 3 L9-14 L28-14 L42-3 L36 15 L13 21 L-1 15Z" fill="var(--color-bone-line)" stroke="var(--color-bone-shade)" strokeWidth={1.4} />
        <circle cx={16} cy={2} r={10} fill="var(--color-intent)" opacity={0.35} filter={`url(#${id}-glow)`} />
        <circle cx={16} cy={2} r={4.2} fill="var(--color-intent)" />
        <circle cx={14.4} cy={0.4} r={1.3} fill="var(--color-surface)" />
        <path d="M-8-17 L3-31 L24-33 L44-21 L50-10 L28-18 L8-13Z" fill="var(--color-bone-shade)" stroke={LINE} strokeWidth={0.9} />
        <path d="M42 3 L58 4 L65 15 L53 25 L40 21Z" fill="var(--color-bone-deep)" />
        <path d="M120-3 L131 0 L135 9 L124 11 L117 6Z" fill="var(--color-bone-line)" />
        <path d="M-8 23 C6 44 24 61 48 62 L83 56 L117 48 L139 35 L128 38 L97 39 L66 41 L43 47 L25 32Z" fill={skull} stroke={LINE} strokeWidth={1.5} />
        <path d="M32 49 L61 49 L90 44 L119 41" fill="none" stroke="var(--color-surface)" strokeWidth={2} />
        <g fill="var(--color-surface)" stroke={LINE} strokeWidth={0.6}>
          <path d="M73 23 L82 24 Q83 35 75 41 L78 30Z" />
          <path d="M98 29 L105 30 L101 40Z" />
          <path d="M119 34 L126 35 L122 41Z" />
          <path d="M49 46 L55 34 L60 44Z" />
        </g>
        <path d="M-21 10 L-31 0 L-35-14 L-27-27" fill="none" stroke="var(--color-surface)" strokeWidth={2} />
        <g fill="none" stroke="var(--color-ink-3)" strokeLinecap="round">
          <path d="M114-1 C145-28 134-61 157-80 C174-94 193-89 200-77" strokeWidth={1.6} />
          <path d="M17 43 C13 65 30 84 55 87 C78 90 91 76 92 65" strokeWidth={1.2} opacity={0.75} />
        </g>
      </g>
    </motion.g>
  );
}

/** The goal: the pearl the dragon swims toward. */
export function Pearl({ x, id }: { x: number; id: string }) {
  const c = "var(--color-intent)";
  return (
    <g transform={`translate(${x} 0)`}>
      <circle className="keel-pearl-halo" r={22} fill={c} opacity={0.16} filter={`url(#${id}-glow)`} />
      <circle r={20} fill="none" stroke={c} strokeWidth={0.8} strokeDasharray="2 3" opacity={0.6} />
      <circle r={13} fill={`url(#${id}-pearl)`} stroke={c} strokeWidth={1.2} />
      <path d="M-7 -4 Q0 -11 7 -5" fill="none" stroke="var(--color-surface)" strokeWidth={1.6} strokeLinecap="round" />
      <g className="keel-pearl-ring">
        <ellipse rx={30} ry={7} transform="rotate(-24)" fill="none" stroke={c} strokeWidth={0.8} opacity={0.5} />
      </g>
    </g>
  );
}
