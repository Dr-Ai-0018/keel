import { motion } from "motion/react";
import { SKULL, TAIL_W, type LPath, type Tone } from "./layout";

/** The head is drawn at 120 long and scaled to the skull length the layout reserves. */
const HEAD_SCALE = SKULL / 120;

/**
 * The bone pen: how the keel's parts are drawn. Layout decides where a bone goes;
 * this file decides what a bone looks like — shaded bone faces with an ink outline,
 * vertebrae as faceted plates, a skull, a pearl. Ids are prefixed per instance.
 */

const LINE = "var(--color-bone-line)";

export function BoneDefs({ id }: { id: string }) {
  return (
    <defs>
      <linearGradient id={`${id}-bone`} x1="0" y1="0" x2=".25" y2="1">
        <stop stopColor="#ffffff" />
        <stop offset=".45" stopColor="var(--color-bone)" />
        <stop offset=".78" stopColor="var(--color-bone-shade)" />
        <stop offset="1" stopColor="var(--color-bone-deep)" />
      </linearGradient>
      <linearGradient id={`${id}-rib`} x1="0" y1="0" x2="1" y2=".4">
        <stop stopColor="var(--color-bone-deep)" />
        <stop offset=".35" stopColor="var(--color-bone-shade)" />
        <stop offset=".66" stopColor="#ffffff" />
        <stop offset="1" stopColor="var(--color-bone-shade)" />
      </linearGradient>
      <linearGradient id={`${id}-skull`} x1="0" y1="0" x2=".6" y2="1">
        <stop stopColor="#ffffff" />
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
        <stop stopColor="#ffffff" />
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

/** Outline colour per tone: walked bones are ink, the stage at work is the intent colour. */
const EDGE: Record<Tone, string> = {
  "rib-done": LINE,
  rib: LINE,
  "rib-plan": "var(--color-ink-3)",
  "spine-future": "var(--color-ink-3)",
  side: "var(--color-side)",
  "side-plan": "var(--color-side)",
  experiment: "var(--color-experiment)",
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
      <path d="M-6 -7 L-2 -5 L4 -6" stroke="#fff" strokeWidth={1.1} fill="none" />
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
      <path d="M-5-6 L-3-9 L1-10" fill="none" stroke="#ffffff" strokeWidth={1.1} />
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
 * The head at "now": a long skull looking ahead at the pearl. Two antlered horns
 * sweep back over the neck, a crest of short spines runs off the back of the skull,
 * the jaw hangs a little open, and the eye is lit — this is where the work is.
 * Local coordinates: the back of the skull sits on the spine at 0, the snout at SKULL.
 */
export function DragonHead({ x, transition, id }: { x: number; transition: object; id: string }) {
  if (Number.isNaN(x)) return null;
  const skull = `url(#${id}-skull)`;
  const horn = `url(#${id}-horn)`;
  return (
    <motion.g initial={false} animate={{ x }} transition={transition}>
      <g transform={`scale(${HEAD_SCALE})`} strokeLinejoin="round" strokeLinecap="round">
        {/* far horn, behind the skull */}
        <path d="M36 -29 C28 -44 14 -56 -8 -66 C-16 -69 -22 -74 -26 -80 C-22 -70 -14 -62 -4 -58 C10 -50 20 -40 26 -26 Z" fill="var(--color-bone-shade)" stroke={LINE} strokeWidth={1} />
        {/* crest: short spines off the back of the skull, longest in the middle */}
        <g fill="var(--color-bone-shade)" stroke={LINE} strokeWidth={0.9}>
          <path d="M8 -18 C-2 -24 -14 -26 -24 -24 C-14 -20 -4 -14 4 -10 Z" />
          <path d="M4 -8 C-8 -10 -22 -8 -34 -2 C-20 -2 -8 -1 2 0 Z" />
          <path d="M4 4 C-6 6 -16 12 -24 18 C-12 16 -2 12 8 8 Z" />
        </g>
        {/* near horn: sweeps back over the neck, one tine up */}
        <path d="M-12 -57 C-16 -68 -14 -78 -6 -87 C-8 -76 -6 -68 -3 -59 Z" fill={horn} stroke={LINE} strokeWidth={1} />
        <path d="M4 -44 C2 -56 6 -64 14 -71 C10 -61 10 -52 11 -41 Z" fill={horn} stroke={LINE} strokeWidth={1} />
        <path d="M24 -28 C14 -42 -4 -56 -30 -64 C-42 -67 -50 -70 -56 -77 C-50 -66 -40 -60 -28 -55 C-10 -48 4 -38 12 -24 Z" fill={horn} stroke={LINE} strokeWidth={1.2} />
        <path d="M17 -33 C5 -46 -12 -55 -38 -63" fill="none" stroke="#ffffff" strokeWidth={1.1} opacity={0.75} />
        {/* lower jaw, open a little about its hinge */}
        <g transform="rotate(7 12 9)">
        <path d="M10 9 C24 22 50 27 78 22 L110 11 C113 9 111 6 107 7 L80 13 C60 16 40 16 24 11 Z" fill={skull} stroke={LINE} strokeWidth={1.4} />
        <path d="M28 18 C46 23 64 22 92 15" fill="none" stroke="#ffffff" strokeWidth={1.2} opacity={0.8} />
        <g fill="#ffffff" stroke={LINE} strokeWidth={0.6}>
          <path d="M66 14 L69 8 L72 13Z" />
          <path d="M80 12 L83 6 L86 11Z" />
          <path d="M94 10 L97 4 L99 9Z" />
        </g>
        </g>
        {/* skull and upper jaw */}
        <path
          d="M2 -6 C4 -22 18 -32 38 -32 C52 -32 60 -27 70 -22 L96 -16 C108 -14 116 -10 120 -4 C122 0 119 4 114 4 L84 6 C70 7 56 8 44 10 C30 12 16 12 8 8 C2 4 0 0 2 -6 Z"
          fill={skull}
          stroke={LINE}
          strokeWidth={1.6}
        />
        {/* upper teeth and one long fang */}
        <g fill="#ffffff" stroke={LINE} strokeWidth={0.6}>
          <path d="M60 7.6 L63 13 L66 7.2Z" />
          <path d="M74 6.6 L77 12 L80 6.3Z" />
          <path d="M100 5 L102 16 L106 4.6Z" />
          <path d="M88 5.8 L90.5 10.5 L93 5.5Z" />
        </g>
        {/* light along the top of the snout, shade along the cheek */}
        <path d="M40 -29 C56 -28 70 -20 98 -13 C108 -11 114 -8 117 -4" fill="none" stroke="#ffffff" strokeWidth={1.6} opacity={0.9} />
        <path d="M14 6 C26 9 40 8 54 5 C46 1 34 0 22 1 Z" fill="var(--color-bone-deep)" opacity={0.4} />
        {/* a suture across the crown and a ridge along the cheek */}
        <path d="M24 -30 C28 -24 26 -18 30 -12" fill="none" stroke="var(--color-bone-deep)" strokeWidth={0.8} opacity={0.7} />
        <path d="M60 -2 C72 -6 86 -6 100 -8" fill="none" stroke="var(--color-bone-deep)" strokeWidth={0.9} opacity={0.6} />
        {/* temple hollow and nasal opening */}
        <path d="M14 -12 C18 -20 26 -22 30 -16 C28 -10 20 -6 14 -12 Z" fill="var(--color-bone-deep)" opacity={0.55} />
        <path d="M106 -9 C110 -12 115 -10 115 -6 C112 -4 108 -5 106 -9 Z" fill="var(--color-bone-line)" />
        {/* the eye socket under a heavy brow, lit */}
        <path d="M34 -14 C36 -22 48 -24 56 -18 C58 -12 52 -6 44 -6 C38 -6 33 -9 34 -14 Z" fill="var(--color-bone-line)" stroke="var(--color-bone-deep)" strokeWidth={0.8} />
        <circle className="keel-eye" cx={46} cy={-14} r={7} fill="var(--color-intent)" opacity={0.45} filter={`url(#${id}-glow)`} />
        <circle cx={46} cy={-14} r={3.2} fill="var(--color-intent)" />
        <circle cx={44.8} cy={-15.2} r={1} fill="#ffffff" />
        <path d="M28 -22 C36 -32 52 -32 62 -22 C54 -26 40 -26 30 -18 Z" fill="var(--color-bone-shade)" stroke={LINE} strokeWidth={1} />
        {/* whiskers: one sweeps up and back, one trails down under the jaw */}
        <g fill="none" stroke="var(--color-ink-3)" strokeWidth={1.2}>
          <path d="M108 -12 C117 -25 107 -36 90 -37 C76 -38 70 -32 60 -37" />
          <path d="M114 2 C104 28 78 30 62 40 C50 48 46 58 52 66" opacity={0.8} />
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
      <path d="M-7 -4 Q0 -11 7 -5" fill="none" stroke="#ffffff" strokeWidth={1.6} strokeLinecap="round" />
      <g className="keel-pearl-ring">
        <ellipse rx={30} ry={7} transform="rotate(-24)" fill="none" stroke={c} strokeWidth={0.8} opacity={0.5} />
      </g>
    </g>
  );
}
