import { useId, useMemo, type KeyboardEvent } from "react";
import { motion, useReducedMotion } from "motion/react";
import type { KeelTree } from "../model";
import {
  buildSerpentGeometry,
  LABEL_TYPE,
  type AtlasMilestone,
  type HeadGeometry,
  type LimbPart,
  type PearlGeometry,
  type RibPart,
  type VertebraPart,
} from "./serpent";

export interface DragonAtlasProps {
  tree: KeelTree;
  onSelect?: (milestoneId: string) => void;
  className?: string;
}

const EASE_OUT = [0.22, 1, 0.36, 1] as const;

const SPINED_PLATE_D =
  "M-8-5 Q-13-8-10-12 L-4-11 Q0-16 5-11 L10-12 Q12-7 8-5 L6-1 L8 5 Q5 12 0 11 Q-7 12-8 5 L-6 0Z";
const SMOOTH_PLATE_D =
  "M-7-5 C-8-9-4-12 0-12 C4-12 7-9 7-5 L5-1 L7 5 Q6 11 0 12 Q-6 11-7 5 L-5 0Z";

interface DefIds {
  bone: string;
  rib: string;
  farBone: string;
  joint: string;
  horn: string;
  skull: string;
  jaw: string;
  pearl: string;
  shadow: string;
  glow: string;
}

function LimbShape({ limb, ids }: { limb: LimbPart; ids: DefIds }) {
  const transform = `translate(${limb.x} ${limb.y}) rotate(${limb.angle}) scale(${limb.scale} ${limb.scale * limb.side})`;
  return (
    <g transform={transform} opacity={limb.opacity}>
      <path
        d="M-7 0 C-19 17 -14 29 3 37 C17 45 25 39 25 25 C25 9 8 3 -7 0Z"
        fill={`url(#${ids.bone})`}
        stroke="#605b51"
        strokeWidth="1.1"
      />
      <path
        d="M9 29 C16 31 22 40 31 55 L58 95 C62 101 56 108 49 104 L21 70 C11 56 2 41 9 29Z"
        fill={`url(#${ids.bone})`}
        stroke="#605b51"
      />
      <path d="M18 37 L51 96" stroke="#fffdf7" strokeWidth="2.5" opacity="0.7" />
      <ellipse cx="54" cy="101" rx="9" ry="7" fill="#d4cdbf" stroke="#686153" />
      <path
        d="M57 105 C71 111 84 116 104 117 L111 126 C90 129 70 123 53 114Z"
        fill={`url(#${ids.bone})`}
        stroke="#625b4e"
      />
      <path
        d="M57 111 C77 127 87 132 105 131 L109 136 C88 140 70 131 50 115Z"
        fill="#b2a995"
        stroke="#675e50"
        strokeWidth="0.8"
      />
      <path
        d="M106 116 L122 118 L130 128 L120 140 L107 137 L102 127Z"
        fill={`url(#${ids.bone})`}
        stroke="#625b4e"
      />
      <g fill={`url(#${ids.bone})`} stroke="#625b4e" strokeWidth="1">
        <path d="M122 120 L144 111 L157 111 L157 115 L145 118 L128 127Z" />
        <path d="M127 129 L149 128 L165 134 L165 139 L148 136 L127 136Z" />
        <path d="M119 137 L139 146 L149 158 L146 162 L134 151 L115 143Z" />
        <path d="M109 135 L109 154 L99 168 L94 167 L101 151 L103 138Z" />
      </g>
      <g fill="#555044">
        <path d="M154 111 Q175 103 174 115 Q166 110 157 118Z" />
        <path d="M164 133 Q181 137 180 150 Q174 142 163 140Z" />
        <path d="M148 157 Q160 166 149 178 Q152 168 143 163Z" />
        <path d="M99 166 Q94 180 84 174 Q93 172 94 163Z" />
      </g>
      <path d="M112 120 L119 128 L115 136" fill="none" stroke="#fffdf7" strokeWidth="1.4" />
    </g>
  );
}

function RibShape({ rib, ids }: { rib: RibPart; ids: DefIds }) {
  const isFar = rib.side === -1;
  return (
    <g
      transform={`translate(${rib.x} ${rib.y}) rotate(${rib.angle}) ${rib.localTransform}`}
      opacity={rib.opacity}
    >
      <path
        d={rib.bodyPath}
        fill={isFar ? `url(#${ids.farBone})` : `url(#${ids.rib})`}
        stroke={isFar ? "#8c806b" : "#6c604b"}
        strokeWidth={isFar ? "0.7" : "0.9"}
      />
      <path
        d={rib.highlightPath}
        fill="none"
        stroke={isFar ? "#eee7d7" : "#fffdf7"}
        strokeWidth="1.3"
        opacity="0.86"
      />
      <ellipse
        cx="-1"
        cy="8"
        rx={rib.jointRx}
        ry={rib.jointRy}
        fill={isFar ? "#c6bba4" : "#e7ddc7"}
        stroke="#85775e"
        strokeWidth="0.75"
      />
      <path d="M-2 5 L1 9" stroke="#fffcf1" strokeWidth="1.2" />
    </g>
  );
}

function VertebraShape({ v, ids }: { v: VertebraPart; ids: DefIds }) {
  return (
    <g transform={`translate(${v.x} ${v.y}) rotate(${v.angle}) scale(${v.scaleX} ${v.scaleY})`}>
      <path
        d={v.spined ? SPINED_PLATE_D : SMOOTH_PLATE_D}
        fill={`url(#${ids.joint})`}
        stroke="#746b5b"
        strokeWidth="0.7"
      />
      <path d="M-4-6 Q0-9 4-6 L3 4 Q0 7-3 4Z" fill="#716858" opacity="0.65" />
      <path d="M-5-6 L-3-9 L1-10" fill="none" stroke="#fffdf7" strokeWidth="1.2" />
      <path d="M4-3 Q5 0 4 4" fill="none" stroke="#efe9db" strokeWidth="1.1" />
    </g>
  );
}

function DragonHead({
  head,
  ids,
  hasCurrent,
}: {
  head: HeadGeometry;
  ids: DefIds;
  hasCurrent: boolean;
}) {
  return (
    <g transform={`translate(${head.x} ${head.y}) rotate(${head.angle}) scale(${head.scale} ${head.scale})`}>
      {/* Horns */}
      <g fill={`url(#${ids.horn})`} stroke="#69604e" strokeWidth="1">
        <path d="M-5-22 C-35-53-61-79-87-88 C-112-97-129-103-139-122 C-112-111-89-117-70-105 C-49-93-32-60 8-39Z" />
        <path d="M-66-93 C-70-112-71-124-62-143 C-62-126-53-113-43-107Z" />
        <path d="M-103-108 C-116-120-123-134-119-151 C-111-134-103-130-92-122Z" />
        <path d="M-15 25 C-44 52-67 54-89 49 C-110 45-124 47-138 57 C-133 36-117 29-92 33 C-69 38-47 26-19 10Z" />
        <path d="M-91 38 C-105 22-109 8-101-8 C-101 13-86 20-76 27Z" />
      </g>
      {/* Back crest plates */}
      <path d="M-11-31 C-35-43-45-43-65-38 Q-42-29-28-12Z" fill="#9a8c72" stroke="#655b4a" />
      <path d="M-15 21 Q-45 18-62 33 Q-33 34-21 42Z" fill="#bdb098" stroke="#655b4a" />
      {/* Cranium & snout */}
      <path
        d="M-24-19 C-22-38 2-46 26-41 L44-29 L64-27 L84-18 L106-17 L128-13 L143 0 L148 15 L144 30 L130 35 L104 29 L83 22 L65 28 L40 32 L24 42 L2 34 L-18 19Z"
        fill={`url(#${ids.skull})`}
        stroke="#625947"
        strokeWidth="1.7"
      />
      <path
        d="M-22-15 L1-28 L24-29 L45-17 L61-13 L81-15 L110-11 L130-4 L136 6 L111 8 L88 7 L58 4 L37-3 L20-11 L-1-7Z"
        fill="#f9f6ee"
        opacity="0.92"
      />
      {/* Orbit socket */}
      <path d="M-13 3 L9-14 L28-14 L42-3 L36 15 L13 21 L-1 15Z" fill="#514d44" stroke="#c7baa0" strokeWidth="1.5" />
      <path d="M2 4 L13-4 L26-3 L25 7 L11 12Z" fill="#bbb2a0" opacity="0.4" />
      {/* Subtle intent ember in the dragon's eye when a current milestone is active */}
      {hasCurrent && (
        <g>
          <circle cx="16" cy="3" r="9" fill="var(--color-intent)" opacity="0.34" filter={`url(#${ids.glow})`} />
          <circle cx="16" cy="3" r="4.2" fill="var(--color-intent)" />
          <circle cx="17.3" cy="1.8" r="1.4" fill="#ffffff" opacity="0.92" />
        </g>
      )}
      {/* Brow ridge & cheek */}
      <path d="M-8-17 L3-31 L24-33 L44-21 L50-10 L28-18 L8-13Z" fill="#a9946e" stroke="#625947" strokeWidth="0.9" />
      <path d="M42 3 L58 4 L65 15 L53 25 L40 21Z" fill="#696154" />
      <path d="M56 7 L62 13 L54 19" fill="none" stroke="#e5dbc7" strokeWidth="1.8" />
      {/* Nostril */}
      <path d="M120-3 L131 0 L135 9 L124 11 L117 6Z" fill="#4d493e" />
      {/* Lower jaw */}
      <path
        d="M-8 23 C6 44 24 61 48 62 L83 56 L117 48 L139 35 L128 38 L97 39 L66 41 L43 47 L25 32Z"
        fill={`url(#${ids.jaw})`}
        stroke="#625947"
        strokeWidth="1.5"
      />
      <path d="M32 49 L61 49 L90 44 L119 41" fill="none" stroke="#fffcf3" strokeWidth="2" />
      {/* Fangs */}
      <g fill="#fffdf4" stroke="#71644d" strokeWidth="0.6">
        <path d="M73 23 L82 24 Q83 35 75 41 L78 30Z" />
        <path d="M98 29 L105 30 L101 40Z" />
        <path d="M119 34 L126 35 L122 41Z" />
        <path d="M49 46 L55 34 L60 44Z" />
      </g>
      <path d="M-21 10 L-31 0 L-35-14 L-27-27" fill="none" stroke="#e8dfca" strokeWidth="2" />
      <path d="M5 26 L14 35 L24 31" fill="none" stroke="#716852" strokeWidth="1" />
      {/* Whiskers */}
      <g fill="none" stroke="#8b744f" strokeLinecap="round">
        <path d="M114-1 C145-28 134-61 157-80 C174-94 193-89 200-77" strokeWidth="1.7" />
        <path d="M121 24 C155 33 176 61 197 64 C219 67 231 47 224 35" strokeWidth="1.5" />
        <path d="M17 43 C13 65 30 84 55 87 C78 90 91 76 92 65" strokeWidth="1.2" opacity="0.75" />
      </g>
      <path d="M-8-38 Q-3-54 9-60 Q3-46 7-38Z" fill="#9b8a69" />
    </g>
  );
}

function DragonPearl({ pearl, ids }: { pearl: PearlGeometry; ids: DefIds }) {
  return (
    <g>
      <g transform={`translate(${pearl.x} ${pearl.y})`}>
        <circle r={pearl.radius * 2.1} fill="var(--color-intent)" opacity="0.16" filter={`url(#${ids.glow})`} />
        <circle r={pearl.radius * 1.65} fill="none" stroke="var(--color-line-strong)" strokeWidth="0.9" opacity="0.8" />
        <circle r={pearl.radius} fill={`url(#${ids.pearl})`} stroke="#aa9060" strokeWidth="1" />
        <path d="M-7-5 Q0-11 7-6" fill="none" stroke="#fffef9" strokeWidth="1.5" />
        <ellipse
          rx={pearl.radius * 2.4}
          ry={pearl.radius * 0.58}
          transform="rotate(-24)"
          fill="none"
          stroke="#a48b5e"
          strokeWidth="0.9"
          opacity="0.72"
        />
      </g>
      {/* Goal label beside the pearl */}
      <g transform={`translate(${pearl.labelX} ${pearl.labelY})`}>
        <text
          textAnchor={pearl.labelAlign}
          fontSize={LABEL_TYPE.goal}
          fontWeight="600"
          fill="var(--color-ink)"
        >
          {pearl.title}
        </text>
        {pearl.caption && (
          <text
            y={LABEL_TYPE.goalCaptionY}
            textAnchor={pearl.labelAlign}
            fontSize={LABEL_TYPE.goalCaption}
            fill="var(--color-ink-3)"
          >
            {pearl.caption}
          </text>
        )}
      </g>
    </g>
  );
}

function MilestoneNode({
  milestone,
  onSelect,
  reduceMotion,
  delay,
}: {
  milestone: AtlasMilestone;
  onSelect?: (id: string) => void;
  reduceMotion: boolean;
  delay: number;
}) {
  const isCurrent = milestone.status === "current";
  const isFuture = milestone.status === "future";
  const { label } = milestone;

  const handleActivate = () => {
    onSelect?.(milestone.id);
  };

  const handleKeyDown = (e: KeyboardEvent<SVGGElement>) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      handleActivate();
    }
  };

  // Curved leader line from bone joint / dotted node to the outer label box.
  const midY = (milestone.y + label.attachY) * 0.5;
  const leaderD = `M ${milestone.x} ${milestone.y} Q ${milestone.x} ${midY} ${label.attachX} ${label.attachY}`;

  const strokeColor = isCurrent
    ? "var(--color-intent)"
    : isFuture
      ? "var(--color-line-strong)"
      : "var(--color-line-strong)";

  return (
    <motion.g
      role="button"
      tabIndex={0}
      aria-label={`${milestone.tag} ${milestone.title}，${milestone.meta}`}
      onClick={handleActivate}
      onKeyDown={handleKeyDown}
      className="cursor-pointer group"
      initial={reduceMotion ? false : { opacity: 0, y: label.side * 6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={reduceMotion ? { duration: 0 } : { duration: 0.36, delay, ease: EASE_OUT }}
    >
      {/* Leader line */}
      <path
        d={leaderD}
        fill="none"
        stroke={strokeColor}
        strokeWidth={isCurrent ? 1.5 : 1}
        strokeDasharray={isFuture ? "3 4" : undefined}
        opacity={isCurrent ? 0.9 : 0.72}
      />

      {/* Anchor marker on spine or future dotted path */}
      {isCurrent ? (
        <g transform={`translate(${milestone.x} ${milestone.y})`}>
          <circle r="13" fill="var(--color-intent)" opacity="0.16" />
          <circle r="7.5" fill="var(--color-surface)" stroke="var(--color-intent)" strokeWidth="2.4" />
          <circle r="3.2" fill="var(--color-intent)" />
        </g>
      ) : isFuture ? (
        <g transform={`translate(${milestone.x} ${milestone.y})`}>
          <circle
            r="6"
            fill="var(--color-surface)"
            stroke="var(--color-ink-3)"
            strokeWidth="1.4"
            strokeDasharray="2.5 2.5"
          />
          <circle r="2" fill="var(--color-ink-3)" />
        </g>
      ) : (
        <g transform={`translate(${milestone.x} ${milestone.y})`}>
          <circle r="6.5" fill="var(--color-surface)" stroke="#746b5b" strokeWidth="1.6" />
          <circle r="2.8" fill="#8b744f" />
        </g>
      )}

      {/* Outer label card */}
      <g transform={`translate(${label.x} ${label.y})`}>
        <rect
          width={label.width}
          height={label.height}
          rx="8"
          fill="var(--color-surface)"
          fillOpacity={isCurrent ? 0.95 : 0.86}
          stroke={isCurrent ? "var(--color-intent)" : "var(--color-line)"}
          strokeWidth={isCurrent ? 1.5 : 1}
        />
        {isCurrent && (
          <rect
            x="0"
            y="8"
            width="3"
            height={label.height - 16}
            rx="1.5"
            fill="var(--color-intent)"
          />
        )}
        <text
          x="11"
          y={LABEL_TYPE.titleY}
          fontSize={LABEL_TYPE.title}
          fontWeight={isCurrent ? "600" : "500"}
          fill={isCurrent ? "var(--color-intent)" : isFuture ? "var(--color-ink-2)" : "var(--color-ink)"}
        >
          <tspan fontWeight="600">{milestone.tag}</tspan>
          <tspan dx="5">{milestone.title}</tspan>
        </text>
        <text
          x="11"
          y={LABEL_TYPE.metaY}
          fontSize={LABEL_TYPE.meta}
          fill={isCurrent ? "var(--color-intent)" : "var(--color-ink-3)"}
          opacity={isCurrent ? 0.88 : 1}
        >
          {milestone.meta}
        </text>
      </g>
    </motion.g>
  );
}

export function DragonAtlas({ tree, onSelect, className }: DragonAtlasProps) {
  const rawId = useId();
  const uid = rawId.replace(/[^a-zA-Z0-9_-]/g, "");
  const reduceMotion = useReducedMotion() ?? false;

  const ids: DefIds = useMemo(
    () => ({
      bone: `${uid}-bone`,
      rib: `${uid}-rib`,
      farBone: `${uid}-far-bone`,
      joint: `${uid}-joint`,
      horn: `${uid}-horn`,
      skull: `${uid}-skull`,
      jaw: `${uid}-jaw`,
      pearl: `${uid}-pearl`,
      shadow: `${uid}-shadow`,
      glow: `${uid}-glow`,
    }),
    [uid],
  );

  const geom = useMemo(() => buildSerpentGeometry(tree), [tree]);
  const hasCurrent = useMemo(
    () => geom.milestones.some((m) => m.status === "current"),
    [geom.milestones],
  );

  // Group body parts by tail-to-head segments for smooth sequential reveal.
  const segments = useMemo(() => {
    return Array.from({ length: geom.segmentCount }, (_, idx) => ({
      idx,
      limbsBack: geom.limbsBack.filter((l) => l.segmentIndex === idx),
      ribsFar: geom.ribsFar.filter((r) => r.segmentIndex === idx),
      ribsNear: geom.ribsNear.filter((r) => r.segmentIndex === idx),
      vertebrae: geom.vertebrae.filter((v) => v.segmentIndex === idx),
      limbsFront: geom.limbsFront.filter((l) => l.segmentIndex === idx),
    }));
  }, [geom]);

  const headDelay = geom.segmentCount * 0.065 + 0.05;
  const futureDelay = headDelay + 0.14;

  return (
    <div
      className={
        className
          ? `relative w-full h-full overflow-hidden ${className}`
          : "relative w-full h-full overflow-hidden"
      }
      style={{ backgroundColor: "var(--color-canvas)" }}
    >
      <svg
        xmlns="http://www.w3.org/2000/svg"
        viewBox={`0 0 ${geom.viewBox.width} ${geom.viewBox.height}`}
        preserveAspectRatio="xMidYMid meet"
        role="img"
        aria-label={`龙骨图鉴：${tree.root.title}，目标 ${tree.goal.title}`}
        className="block w-full h-full select-none"
      >
        <defs>
          <linearGradient id={ids.bone} x1="0" y1="0" x2="1" y2="0.8">
            <stop stopColor="#fbf8ef" />
            <stop offset="0.34" stopColor="#ddd5c4" />
            <stop offset="0.64" stopColor="#f5f0e4" />
            <stop offset="1" stopColor="#9c9079" />
          </linearGradient>
          <linearGradient id={ids.rib} x1="0" y1="0" x2="1" y2="0.5">
            <stop stopColor="#8e8169" />
            <stop offset="0.28" stopColor="#f7f2e7" />
            <stop offset="0.62" stopColor="#e8deca" />
            <stop offset="1" stopColor="#ac9d80" />
          </linearGradient>
          <linearGradient id={ids.farBone} x1="0" y1="0" x2="1" y2="1">
            <stop stopColor="#9d8e72" />
            <stop offset="0.5" stopColor="#ded3bd" />
            <stop offset="1" stopColor="#b7a88a" />
          </linearGradient>
          <linearGradient id={ids.joint} x1="0" y1="0" x2="0" y2="1">
            <stop stopColor="#fcf9f0" />
            <stop offset="0.4" stopColor="#e5ddcc" />
            <stop offset="0.7" stopColor="#ad9f84" />
            <stop offset="1" stopColor="#dbd2bf" />
          </linearGradient>
          <linearGradient id={ids.horn} x1="0" y1="0" x2="1" y2="1">
            <stop stopColor="#f8f3e5" />
            <stop offset="0.45" stopColor="#a28c63" />
            <stop offset="0.7" stopColor="#d7c6a5" />
            <stop offset="1" stopColor="#6f624c" />
          </linearGradient>
          <linearGradient id={ids.skull} x1="0" y1="0" x2="0.5" y2="1">
            <stop stopColor="#fcf8ed" />
            <stop offset="0.5" stopColor="#ded3bc" />
            <stop offset="1" stopColor="#a38e68" />
          </linearGradient>
          <linearGradient id={ids.jaw} x1="0" y1="0" x2="1" y2="1">
            <stop stopColor="#ddd2ba" />
            <stop offset="0.55" stopColor="#fcf7e9" />
            <stop offset="1" stopColor="#a79470" />
          </linearGradient>
          <radialGradient id={ids.pearl}>
            <stop stopColor="#fffef7" />
            <stop offset="0.65" stopColor="#ece1c6" />
            <stop offset="1" stopColor="#b39c71" />
          </radialGradient>
          <filter id={ids.shadow} x="-25%" y="-25%" width="150%" height="150%">
            <feGaussianBlur stdDeviation="5" />
          </filter>
          <filter id={ids.glow} x="-150%" y="-150%" width="400%" height="400%">
            <feGaussianBlur stdDeviation="9" />
          </filter>
        </defs>

        {/* Soft ground shadow beneath the dragon body */}
        <motion.path
          d={geom.spinePath}
          fill="none"
          stroke="#6d624b"
          strokeWidth="24"
          strokeLinecap="round"
          opacity="0.11"
          transform="translate(0 12)"
          filter={`url(#${ids.shadow})`}
          initial={reduceMotion ? false : { pathLength: 0, opacity: 0 }}
          animate={{ pathLength: 1, opacity: 0.11 }}
          transition={reduceMotion ? { duration: 0 } : { duration: 0.85, ease: EASE_OUT }}
        />

        {/* Core spine chord */}
        <motion.g
          initial={reduceMotion ? false : { opacity: 0 }}
          animate={{ opacity: 1 }}
          transition={reduceMotion ? { duration: 0 } : { duration: 0.6, ease: EASE_OUT }}
        >
          <path d={geom.spinePath} fill="none" stroke="#756b58" strokeWidth="5" strokeLinecap="round" />
          <path d={geom.spinePath} fill="none" stroke="#d6cbb4" strokeWidth="2.1" strokeLinecap="round" />
        </motion.g>

        {/* Sequential tail-to-head skeletal segments */}
        {segments.map((seg) => {
          const delay = seg.idx * 0.065;
          return (
            <motion.g
              key={seg.idx}
              initial={reduceMotion ? false : { opacity: 0 }}
              animate={{ opacity: 1 }}
              transition={reduceMotion ? { duration: 0 } : { duration: 0.38, delay, ease: EASE_OUT }}
            >
              {seg.limbsBack.map((l) => (
                <LimbShape key={l.id} limb={l} ids={ids} />
              ))}
              {seg.ribsFar.map((r) => (
                <RibShape key={r.id} rib={r} ids={ids} />
              ))}
              {seg.ribsNear.map((r) => (
                <RibShape key={r.id} rib={r} ids={ids} />
              ))}
              {seg.vertebrae.map((v) => (
                <VertebraShape key={v.id} v={v} ids={ids} />
              ))}
              {seg.limbsFront.map((l) => (
                <LimbShape key={l.id} limb={l} ids={ids} />
              ))}
            </motion.g>
          );
        })}

        {/* Future dotted trajectory from dragon's head to the pearl (avoid pathLength so dasharray stays intact) */}
        <motion.path
          d={geom.futurePath}
          fill="none"
          stroke="var(--color-ink-3)"
          strokeWidth="2.4"
          strokeLinecap="round"
          strokeDasharray="1 11"
          initial={reduceMotion ? false : { opacity: 0 }}
          animate={{ opacity: 0.78 }}
          transition={reduceMotion ? { duration: 0 } : { duration: 0.48, delay: futureDelay, ease: EASE_OUT }}
        />

        {/* Dragon head at "now" */}
        <motion.g
          initial={reduceMotion ? false : { opacity: 0 }}
          animate={{ opacity: 1 }}
          transition={reduceMotion ? { duration: 0 } : { duration: 0.42, delay: headDelay, ease: EASE_OUT }}
        >
          <DragonHead head={geom.head} ids={ids} hasCurrent={hasCurrent} />
        </motion.g>

        {/* Dragon pearl (goal) */}
        <motion.g
          initial={reduceMotion ? false : { opacity: 0 }}
          animate={{ opacity: 1 }}
          transition={reduceMotion ? { duration: 0 } : { duration: 0.42, delay: futureDelay + 0.12, ease: EASE_OUT }}
        >
          <DragonPearl pearl={geom.pearl} ids={ids} />
        </motion.g>

        {/* Interactive milestone nodes & collision-avoided outer labels */}
        <g>
          {geom.milestones.map((m, i) => {
            const mDelay =
              m.status === "future"
                ? futureDelay + 0.1 + i * 0.03
                : Math.min(headDelay, m.u * geom.segmentCount * 0.065 + 0.14);
            return (
              <MilestoneNode
                key={m.id}
                milestone={m}
                onSelect={onSelect}
                reduceMotion={reduceMotion}
                delay={mDelay}
              />
            );
          })}
        </g>
      </svg>
    </div>
  );
}
