import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, animate, motion, useMotionValue, useMotionValueEvent, usePresence, useReducedMotion } from "motion/react";
import { Check, ChevronRight, Compass, CornerUpLeft, LocateFixed, X } from "lucide-react";
import type { LedgerEvent } from "@keel/shared";
import { useSociety } from "../store/society";
import { useUi } from "../app/ui";
import { agentColor, initialsOf } from "../lib/labels";
import { describeNode } from "./describe";
import { api } from "../lib/api";
import { findPath, type KeelNode, type KeelTree } from "./model";
import { deriveFromBoard, snapshotAt } from "./source";
import { sampleKeel } from "./sample";
import { SKULL, TAIL_W, fin, layoutKeel, type KeelLayout, type LLane, type LStage, type LVertebra, type Tone } from "./layout";
import { KeelRail } from "./KeelRail";
import { ReplayBar } from "./ReplayBar";

const RAIL_W = 296;

/** Lines thin out with depth: the main keel is a bone, each level below is finer. */
const LANE_WIDTH = [3, 2.4, 1.6, 1.1, 1];
const TONE: Record<Tone, { stroke: string; dash?: string; opacity?: number }> = {
  "spine-future": { stroke: "var(--color-ink-3)", dash: "6 6" },
  rib: { stroke: "var(--color-intent)" },
  "rib-done": { stroke: "var(--color-ink)", opacity: 0.55 },
  "rib-plan": { stroke: "var(--color-ink-3)", dash: "5 5" },
  side: { stroke: "var(--color-side)" },
  "side-plan": { stroke: "var(--color-side)", dash: "5 5" },
  experiment: { stroke: "var(--color-experiment)", dash: "5 4" },
};
const MARK = { main: "var(--color-ink)", side: "var(--color-side)", experiment: "var(--color-experiment)" };
const NODE_SIZE = [22, 18, 15, 12, 11];
/** Bones grow out of the spine one after another, then their twigs, then the names. */
const GROW_EASE = [0.22, 1, 0.36, 1] as const;
const growDelay = (order: number, depth: number) => Math.min(order, 10) * 0.045 + Math.max(0, depth - 1) * 0.14;

function useSampleMode(): boolean {
  return useMemo(() => new URLSearchParams(window.location.search).get("keel") === "sample", []);
}

interface Camera {
  x: number;
  y: number;
  k: number;
}

export function KeelView() {
  const ui = useUi();
  const reduce = useReducedMotion();
  const sample = useSampleMode();
  const items = useSociety((s) => s.items);
  const running = useSociety((s) => s.running);
  const lastSeq = useSociety((s) => s.lastSeq);
  const liveEvents = useSociety((s) => s.events);

  // Replay: full ledger, fetched the first time the scrubber is touched.
  const [history, setHistory] = useState<LedgerEvent[] | null>(null);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [replaySeq, setReplaySeq] = useState<number | null>(null);
  const loadHistory = useCallback(async () => {
    if (history || loadingHistory) return;
    setLoadingHistory(true);
    try {
      const all: LedgerEvent[] = [];
      let after = 0;
      for (;;) {
        const page = await api.events(after, 500);
        all.push(...page);
        if (page.length < 500) break;
        after = page[page.length - 1]!.seq;
      }
      setHistory(all);
    } finally {
      setLoadingHistory(false);
    }
  }, [history, loadingHistory]);
  // The fetched ledger plus whatever streamed in since, so a later replay is never stale.
  const ledger = useMemo(() => {
    if (!history) return null;
    const after = history.at(-1)?.seq ?? 0;
    const tail = liveEvents.filter((e) => e.seq > after);
    return tail.length ? [...history, ...tail] : history;
  }, [history, liveEvents]);

  const tree: KeelTree = useMemo(() => {
    if (sample) return sampleKeel();
    if (replaySeq !== null && ledger) {
      const snap = snapshotAt(items, ledger, replaySeq);
      return deriveFromBoard(snap.items, snap.running);
    }
    return deriveFromBoard(items, running);
  }, [sample, items, running, ledger, replaySeq]);

  // Drill-down: the focused node is drawn as the spine. Stored by id so live updates keep it.
  const [focusId, setFocusId] = useState<string>(tree.root.id);
  const path = useMemo(() => findPath(tree.root, focusId) ?? [tree.root], [tree, focusId]);
  const focus = path[path.length - 1]!;
  const [toggled, setToggled] = useState<Set<string>>(() => new Set());
  const [highlight, setHighlight] = useState<Set<string>>(() => new Set());

  const layout = useMemo(() => layoutKeel(focus, { toggled, describe: describeNode }), [focus, toggled]);

  const goTo = useCallback((id: string) => {
    setFocusId(id);
    setToggled(new Set());
  }, []);
  const drill = useCallback(
    (node: KeelNode) => {
      if (node.children.length > 0 || node.branches.length > 0) goTo(node.id);
    },
    [goTo],
  );
  const climb = useCallback(() => {
    if (path.length < 2) return false;
    goTo(path[path.length - 2]!.id);
    return true;
  }, [path, goTo]);

  /* ───── camera ───── */
  const stageRef = useRef<HTMLDivElement>(null);
  const [cam, setCam] = useState<Camera>({ x: 40, y: 300, k: 1 });
  const fit = useCallback((l: KeelLayout) => {
    const el = stageRef.current;
    if (!el) return;
    const w = el.clientWidth - RAIL_W - 24;
    const h = el.clientHeight;
    const { minX, maxX, minY, maxY } = l.bounds;
    // Shrink a little to show the whole level when that keeps text readable; otherwise frame "now".
    // Whole level if it fits; otherwise from "now" to the pearl, so the head and its goal are in view.
    const wide = (w - 48) / (maxX - minX) < 0.8;
    const spanW = wide ? l.goal.x + 60 - (l.now - 60) : maxX - minX;
    const k = Math.max(wide ? 0.56 : 0.6, Math.min(1, (h - 40) / (maxY - minY), (w - 48) / spanW));
    const content = (maxX - minX) * k;
    let x: number;
    if (content <= w - 48) x = 24 + (w - 48 - content) / 2 - minX * k;
    else {
      x = Math.min(24 - minX * k, w - 24 - (l.goal.x + 60) * k);
      // Never at the cost of the stage being worked on.
      if (x + l.now * k < 24) x = 60 - l.now * k;
    }
    const y = h / 2 - ((minY + maxY) / 2) * k;
    setCam({ x, y, k });
  }, []);
  // Re-frame when the level changes, not on every live update.
  const framedFor = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (framedFor.current === focus.id) return;
    framedFor.current = focus.id;
    fit(layout);
  }, [focus.id, layout, fit]);

  const drag = useRef<{ x: number; y: number; cx: number; cy: number } | null>(null);
  const onPointerDown = (e: React.PointerEvent) => {
    if ((e.target as HTMLElement).closest("button,a,input")) return;
    drag.current = { x: e.clientX, y: e.clientY, cx: cam.x, cy: cam.y };
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  };
  const onPointerMove = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    setCam((c) => ({ ...c, x: d.cx + e.clientX - d.x, y: d.cy + e.clientY - d.y }));
  };
  const onPointerUp = () => {
    drag.current = null;
  };
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      if (e.ctrlKey || e.metaKey) {
        const rect = el.getBoundingClientRect();
        const px = e.clientX - rect.left;
        const py = e.clientY - rect.top;
        setCam((c) => {
          const k = Math.min(1.6, Math.max(0.45, c.k * Math.exp(-e.deltaY * 0.0025)));
          return { k, x: px - ((px - c.x) / c.k) * k, y: py - ((py - c.y) / c.k) * k };
        });
      } else {
        const dx = e.shiftKey ? e.deltaY : e.deltaX;
        const dy = e.shiftKey ? 0 : e.deltaY;
        setCam((c) => ({ ...c, x: c.x - dx, y: c.y - dy }));
      }
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  const locate = useCallback(
    (id: string) => {
      const inView = layout.vertebrae.find((v) => v.node.id === id) ?? layout.lanes.find((l) => l.node.id === id);
      if (inView) {
        const el = stageRef.current;
        if (el) setCam((c) => ({ ...c, x: (el.clientWidth - RAIL_W) / 2 - inView.x * c.k, y: el.clientHeight / 2 - inView.y * c.k }));
      } else {
        // Deeper than what is open here: drill to its parent first.
        const p = findPath(tree.root, id);
        if (p && p.length >= 2) goTo(p[p.length - 2]!.id);
      }
      setHighlight(new Set([id]));
    },
    [layout, tree, goTo],
  );

  useEffect(() => {
    if (highlight.size === 0) return;
    const t = setTimeout(() => setHighlight(new Set()), 2400);
    return () => clearTimeout(t);
  }, [highlight]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (document.querySelector('[role="dialog"]')) return;
      climb();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [climb]);

  /** A node or lane: open what has depth, read what is a card. */
  const press = (node: KeelNode, el: HTMLElement) => {
    if (node.children.length > 0 || node.branches.length > 0) drill(node);
    else if (node.itemId) ui.openItem(node.itemId, { returnFocus: el });
    else setHighlight(new Set([node.id]));
  };
  /** A stage capsule folds and unfolds its ribs; its chevron drills in. */
  const onStage = (s: LStage) => {
    if (s.node.children.length + s.node.branches.length === 0) return;
    setToggled((prev) => {
      const next = new Set(prev);
      if (next.has(s.node.id)) next.delete(s.node.id);
      else next.add(s.node.id);
      return next;
    });
  };

  const t = reduce ? { duration: 0 } : { type: "spring" as const, stiffness: 170, damping: 26 };
  // Once the keel is on screen, bones that arrive wait for the ones leaving to fold back in.
  const settled = useRef(false);
  useEffect(() => {
    const id = setTimeout(() => (settled.current = true), 400);
    return () => clearTimeout(id);
  }, []);
  const handoff = () => (settled.current ? 0.38 : 0);
  const { minX, minY, maxX, maxY } = layout.bounds;
  const live = replaySeq === null;
  const isRoot = path.length === 1;

  return (
    <div className="flex h-full flex-col">
      <div
        ref={stageRef}
        className="keel-stage relative min-h-0 flex-1 cursor-grab overflow-hidden active:cursor-grabbing"
        style={{ backgroundPosition: `${cam.x}px ${cam.y}px`, backgroundSize: `${22 * cam.k}px ${22 * cam.k}px` }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        role="region"
        aria-label="龙骨视图：主线清单"
      >
        <Breadcrumb path={path} onPick={goTo} />
        <AnimatePresence mode="popLayout" initial={false}>
          <motion.div
            key={focus.id}
            className="pointer-events-none absolute inset-0"
            initial={reduce ? false : { opacity: 0, scale: 0.96 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={reduce ? undefined : { opacity: 0, transition: { duration: 0.15 } }}
            transition={reduce ? { duration: 0 } : { duration: 0.32, ease: [0.22, 1, 0.36, 1] }}
          >
            <div
              className="keel-world pointer-events-auto absolute top-0 left-0 origin-top-left"
              style={{ transform: `translate(${cam.x}px, ${cam.y}px) scale(${cam.k})` }}
            >
              <svg
                aria-hidden="true"
                className="pointer-events-none absolute overflow-visible"
                style={{ left: minX, top: minY, width: maxX - minX, height: maxY - minY }}
                viewBox={`${minX} ${minY} ${maxX - minX} ${maxY - minY}`}
              >
                <Spine from={layout.spine.from} solidTo={layout.spine.solidTo} to={layout.spine.to} head={layout.head} />
                <AnimatePresence>
                  {layout.paths.map((p) => {
                    const s = TONE[p.tone];
                    const look = p.bone
                      ? { fill: s.dash ? "var(--color-ink-3)" : s.stroke, opacity: s.dash ? 0.42 : (s.opacity ?? 0.92) }
                      : {
                          fill: "none",
                          stroke: s.stroke,
                          strokeWidth: LANE_WIDTH[Math.min(p.depth, LANE_WIDTH.length - 1)],
                          strokeDasharray: s.dash,
                          strokeLinecap: "round" as const,
                          opacity: s.opacity ?? (p.depth >= 3 ? 0.8 : 1),
                        };
                    return (
                      <Grow
                        key={p.key}
                        origin={p.origin}
                        delay={handoff() + growDelay(p.order, p.depth)}
                        leaveDelay={p.depth >= 3 ? 0 : 0.12}
                        still={!!reduce}
                      >
                        <motion.path initial={false} animate={{ d: p.d }} transition={t} {...look} />
                      </Grow>
                    );
                  })}
                </AnimatePresence>
                {layout.markers.map((m) => {
                  const color = MARK[m.tone];
                  if (m.kind === "cross")
                    return <path key={m.key} d={`M${m.x - 4} ${m.y - 4}l8 8M${m.x + 4} ${m.y - 4}l-8 8`} stroke={color} strokeWidth={1.6} />;
                  if (m.kind === "joint" && (m.r ?? 3) >= 5)
                    return (
                      <ellipse key={m.key} cx={m.x} cy={m.y} rx={m.r! * 1.35} ry={m.r! * 1.15} fill="var(--color-surface)" stroke="var(--color-ink)" strokeWidth={1.4} />
                    );
                  if (m.kind === "joint")
                    return (
                      <g key={m.key}>
                        <ellipse cx={m.x} cy={m.y} rx={(m.r ?? 3) * 1.25} ry={m.r ?? 3} fill="var(--color-ink)" />
                        <ellipse cx={m.x - (m.r ?? 3) * 0.3} cy={m.y - (m.r ?? 3) * 0.35} rx={(m.r ?? 3) * 0.45} ry={(m.r ?? 3) * 0.3} fill="var(--color-canvas)" opacity={0.35} />
                      </g>
                    );
                  if (m.kind === "stage-end")
                    return <path key={m.key} d={`M${m.x} -11 V11`} stroke="var(--color-ink-3)" strokeWidth={1.4} strokeLinecap="round" opacity={0.7} />;
                  return <circle key={m.key} cx={m.x} cy={m.y} r={3.2} fill={m.filled ? color : "var(--color-surface)"} stroke={color} strokeWidth={1.4} />;
                })}
                <DragonHead x={layout.head} transition={t} />
                <Pearl x={layout.goal.x} />
              </svg>

              <HeadCard focus={focus} isRoot={isRoot} onOpen={(el) => focus.itemId && ui.openItem(focus.itemId, { returnFocus: el })} />

              {layout.stages.map((s) => (
                <StageBone key={s.key} s={s} live={live} transition={t} onPress={() => onStage(s)} onDrill={() => drill(s.node)} />
              ))}

              <AnimatePresence>
                {layout.lanes.map((l) => (
                  <LaneLabel
                    key={l.key}
                    l={l}
                    transition={t}
                    appear={reduce ? null : handoff() + growDelay(l.order, l.depth) + 0.2}
                    highlighted={highlight.has(l.node.id)}
                    onPress={(el) => press(l.node, el)}
                  />
                ))}
              </AnimatePresence>

              <AnimatePresence>
                {layout.vertebrae.map((v) => (
                  <Vertebra
                    key={v.key}
                    v={v}
                    transition={t}
                    appear={reduce ? null : handoff() + growDelay(v.order, v.depth) + 0.18}
                    highlighted={highlight.has(v.node.id)}
                    onPress={(el) => press(v.node, el)}
                  />
                ))}
              </AnimatePresence>

              <div className="pointer-events-none absolute w-[120px] text-center text-[11px] text-ink-3" style={{ left: layout.goal.x - 60, top: 28 }}>
                {isRoot ? (
                  <>
                    <b className="block text-[12px] text-ink">{tree.goal.title}</b>
                    {tree.goal.caption}
                  </>
                ) : (
                  <>
                    <b className="block text-[12px] text-ink">收束</b>
                    {focus.lane === "main" ? "完成后回到上一层" : focus.lane === "side" ? "汇回主线" : "不汇回即放弃"}
                  </>
                )}
              </div>
            </div>
          </motion.div>
        </AnimatePresence>

        <button type="button" className="btn absolute bottom-3 left-3 z-10 shadow-[var(--shadow-float)]" onClick={() => fit(layout)} title="把镜头带回现在">
          <LocateFixed size={14} strokeWidth={1.75} aria-hidden="true" />
          定位现在
        </button>

        <KeelRail tree={tree} focus={focus} onLocate={locate} width={RAIL_W} />
      </div>

      <ReplayBar disabled={sample} history={ledger} loading={loadingHistory} lastSeq={lastSeq} value={replaySeq} onActivate={loadHistory} onSeek={setReplaySeq} />
    </div>
  );
}

/**
 * A bone grows out of its root: scaled about that point in the drawing's own
 * coordinates (an SVG transform attribute, so no CSS transform-box guesswork),
 * and shrinks back into it when it leaves.
 */
function Grow({
  origin,
  delay,
  leaveDelay,
  still,
  children,
}: {
  origin: [number, number];
  delay: number;
  leaveDelay: number;
  still: boolean;
  children: React.ReactNode;
}) {
  const ref = useRef<SVGGElement>(null);
  const [present, done] = usePresence();
  const k = useMotionValue(still ? 1 : 0);
  const [ox, oy] = origin;
  const paint = useCallback(
    (v: number) => {
      const g = ref.current;
      if (!g) return;
      if (v >= 1) g.removeAttribute("transform");
      else g.setAttribute("transform", `translate(${ox} ${oy}) scale(${v}) translate(${-ox} ${-oy})`);
      g.setAttribute("opacity", String(Math.min(1, v * 2.5)));
    },
    [ox, oy],
  );
  useMotionValueEvent(k, "change", paint);
  useLayoutEffect(() => paint(k.get()), [paint, k]);
  useEffect(() => {
    if (present) {
      const run = animate(k, 1, still ? { duration: 0 } : { duration: 0.5, ease: GROW_EASE, delay });
      return () => run.stop();
    }
    // Twigs fold in first, then the rib draws back into its root.
    const run = animate(k, 0, still ? { duration: 0 } : { duration: 0.28, ease: [0.55, 0, 0.75, 0.2], delay: leaveDelay });
    void run.then(() => done?.());
    return () => run.stop();
    // Grow once on arrival and shrink once on leaving; later layout moves are the path's own job.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [present]);
  return <g ref={ref}>{children}</g>;
}

/**
 * The spine: a thin tail curling out of the intent card, then a chain of vertebrae
 * that thickens toward the head — the further the work has come, the stronger the
 * body. Ahead of the head, the way to the pearl is a row of faint beads.
 */
/** Scales along the back rise and fall a little, so the ridge never reads as a saw. */
const SCALE_RHYTHM = [1, 0.55, 0.8, 0.45, 0.95, 0.6, 0.7];

function Spine({ from, solidTo, to, head }: { from: number; solidTo: number; to: number; head: number }) {
  const body = from + TAIL_W;
  const span = Math.max(1, solidTo - body);
  const t = (x: number) => Math.min(1, Math.max(0, (x - body) / span));
  const half = (x: number) => 2.6 + 3 * t(x);
  const bones: number[] = [];
  for (let x = body + 12; x < solidTo - 6; x += 13) bones.push(x);
  const ahead: number[] = [];
  const start = Number.isNaN(head) ? solidTo : head + SKULL + 10;
  for (let x = start + 8; x < to - 22; x += 13) ahead.push(x);
  return (
    <g>
      {ahead.map((x) => (
        <circle key={x} cx={x} cy={0} r={1.6} fill="var(--color-ink-3)" opacity={0.5} />
      ))}
      {/* the tail: curls once, with a small fin */}
      <path
        d={`M${body + 2} 0 C${body - 16} 0,${body - 22} 7,${body - 36} 6 C${body - 48} 5,${from + 10} -4,${from + 2} -2`}
        fill="none"
        stroke="var(--color-ink)"
        strokeWidth={1.6}
        strokeLinecap="round"
        opacity={0.75}
      />
      <path d={`M${body - 26} 4 Q${body - 34} -6 ${body - 44} -10 Q${body - 36} -2 ${body - 38} 5 Z`} fill="var(--color-ink)" opacity={0.45} />
      {solidTo > body + 2 && (
        <>
          <path
            d={`M${body} ${-half(body)} L${solidTo} ${-half(solidTo)} L${solidTo} ${half(solidTo)} L${body} ${half(body)} Z`}
            fill="var(--color-ink)"
          />
          {/* a low ridge of scales runs the whole back, rising toward the head */}
          {bones.map((x, i) =>
            i % 2 ? null : (
              <path key={`s${x}`} d={fin(x, (4 + 7 * t(x)) * SCALE_RHYTHM[(i / 2) % SCALE_RHYTHM.length]!, 7, 0.75)} transform={`translate(0 ${-half(x) + 0.5})`} fill="var(--color-ink)" opacity={0.22} />
            ),
          )}
          {/* segment joints notch the bone, so it reads as vertebrae and not a rod */}
          {bones.map((x) => (
            <path key={x} d={`M${x} ${-half(x) - 0.8} q1.8 ${half(x) + 0.8} 0 ${2 * half(x) + 1.6}`} stroke="var(--color-canvas)" strokeWidth={1.3} fill="none" opacity={0.6} />
          ))}
          <path d={`M${body + 4} ${-half(body) + 0.9} L${solidTo - 4} ${-half(solidTo) + 1.1}`} stroke="var(--color-canvas)" strokeWidth={0.8} opacity={0.25} strokeLinecap="round" />
        </>
      )}
    </g>
  );
}

/** The head at "now": a skull with swept-back horns, looking at the pearl. */
function DragonHead({ x, transition }: { x: number; transition: object }) {
  if (Number.isNaN(x)) return null;
  const c = "var(--color-intent)";
  return (
    <motion.g initial={false} animate={{ x }} transition={transition}>
      <g transform="scale(1.45)">
        {/* horns sweep back over the neck; the long one forks once, like antlers */}
        <path d="M22 -17 C14 -38 -2 -52 -28 -60" fill="none" stroke={c} strokeWidth={3} strokeLinecap="round" />
        <path d="M5 -42 L-8 -55" fill="none" stroke={c} strokeWidth={1.8} strokeLinecap="round" />
        <path d="M-10 -50 L-16 -64" fill="none" stroke={c} strokeWidth={1.5} strokeLinecap="round" />
        <path d="M36 -19 C33 -31 25 -39 12 -44" fill="none" stroke={c} strokeWidth={2} strokeLinecap="round" />
        {/* a mane flowing back from the skull */}
        <path d="M6 -11 Q-6 -22 -22 -24 Q-10 -15 -4 -6 Z" fill={c} opacity={0.45} />
        {/* lower jaw, a little open */}
        <path d="M8 6 C24 14 50 16 70 9 L66 5 C50 9 30 9 14 4 Z" fill="var(--color-surface)" stroke={c} strokeWidth={1.5} strokeLinejoin="round" />
        {/* skull and upper jaw */}
        <path
          d="M0 -8 C12 -22 42 -25 60 -15 L80 -6 C83 -3 81 0 77 0 C60 1 40 2 24 4 C12 5 4 4 0 1 Z"
          fill="var(--color-surface)"
          stroke={c}
          strokeWidth={1.8}
          strokeLinejoin="round"
        />
        <path d="M30 -17 Q40 -24 52 -17" fill="none" stroke={c} strokeWidth={1.8} strokeLinecap="round" />
        <circle cx={42} cy={-11} r={2.6} fill={c} />
        <circle cx={74} cy={-5} r={1} fill={c} />
        <path d="M40 2 l1.5 3.5 M50 1.5 l1.5 3.5 M60 1 l1.5 3" stroke={c} strokeWidth={1} strokeLinecap="round" />
      </g>
    </motion.g>
  );
}

/** The goal: the pearl the dragon swims toward. */
function Pearl({ x }: { x: number }) {
  const c = "var(--color-intent)";
  return (
    <g>
      <circle cx={x} cy={0} r={20} fill="none" stroke={c} strokeWidth={0.8} strokeDasharray="2 3" opacity={0.7} />
      <circle cx={x} cy={0} r={13} fill="var(--color-surface)" stroke={c} strokeWidth={1.6} />
      <circle cx={x} cy={0} r={7} fill={c} opacity={0.55} />
      <circle cx={x - 4} cy={-5} r={2.4} fill="var(--color-surface)" opacity={0.8} />
    </g>
  );
}

function StageBone({ s, live, transition, onPress, onDrill }: { s: LStage; live: boolean; transition: object; onPress(): void; onDrill(): void }) {
  const look =
    s.when === "current"
      ? "bg-intent text-white shadow-[0_0_0_4px_rgb(67_56_202/0.12)]"
      : s.when === "past"
        ? "border border-write/45 bg-surface text-ink-2"
        : "border border-dashed border-ink-3/60 bg-surface text-ink-2";
  const deep = s.node.children.length > 0;
  const name = `${s.node.tag ?? ""} ${s.node.title}`.trim();
  const hint = s.folded ? "展开这一段" : "收起这一段";
  return (
    <motion.div
      initial={false}
      animate={{ x: s.x, y: -12 }}
      transition={transition}
      className={`absolute top-0 left-0 flex h-6 items-center rounded-[7px] text-[12px] whitespace-nowrap ${look}`}
      style={{ width: s.width }}
    >
      <button
        type="button"
        onClick={onPress}
        title={hint}
        aria-expanded={deep ? !s.folded : undefined}
        aria-label={`${name}，${s.done}/${s.total}，${hint}`}
        className="flex h-full flex-1 items-center justify-center gap-1.5 rounded-[7px] pl-2.5"
      >
        {s.when === "past" && <Check size={12} strokeWidth={2.6} className="text-write" aria-hidden="true" />}
        {s.when === "current" && <span className="text-[10.5px] font-semibold opacity-85">{live ? "现在" : "回放"}</span>}
        <b className="font-semibold">{s.node.tag}</b>
        <span>{s.node.title}</span>
        <span className={`text-[10.5px] tabular-nums ${s.when === "current" ? "opacity-75" : "text-ink-3"}`}>
          {s.done}/{s.total}
        </span>
      </button>
      {deep && (
        <button
          type="button"
          onClick={onDrill}
          title="钻进这一段"
          aria-label={`钻进 ${name}`}
          className={`grid h-full w-[22px] shrink-0 place-items-center rounded-r-[7px] ${s.when === "current" ? "hover:bg-white/15" : "hover:bg-ink/5"}`}
        >
          <ChevronRight size={13} strokeWidth={2} aria-hidden="true" />
        </button>
      )}
    </motion.div>
  );
}

function LaneLabel({ l, transition, appear, highlighted, onPress }: { l: LLane; transition: object; appear: number | null; highlighted: boolean; onPress(el: HTMLElement): void }) {
  const node = l.node;
  const color = node.lane === "side" ? "text-side" : node.lane === "experiment" ? "text-experiment" : node.state === "todo" ? "text-ink-2" : "text-ink";
  const prefix = node.lane === "side" ? "支线 · " : node.lane === "experiment" ? "试验 · " : "";
  const deep = node.children.length > 0 || node.branches.length > 0;
  return (
    <motion.button
      type="button"
      initial={appear === null ? false : { opacity: 0, x: l.x, y: l.y }}
      animate={{ opacity: 1, x: l.x, y: l.y }}
      exit={appear === null ? undefined : { opacity: 0, transition: { duration: 0.15 } }}
      transition={{ ...transition, opacity: { duration: 0.35, delay: appear ?? 0 } }}
      onClick={(e) => onPress(e.currentTarget)}
      aria-label={`${prefix}${node.title}：${describeNode(node)}${deep ? "，钻进去" : ""}`}
      title={node.caption ?? (deep ? "钻进这条龙骨" : undefined)}
      className={`absolute top-0 left-0 flex h-5 items-center gap-1.5 rounded-[6px] bg-canvas/85 px-1 whitespace-nowrap hover:bg-ink/[0.05] ${highlighted ? "outline-2 outline-intent" : ""}`}
      style={{ translate: l.anchor === "right" ? "0 -50%" : l.anchor === "above" ? "-50% calc(-100% - 6px)" : "-50% 6px" }}
    >
      <span className={`${l.depth === 1 ? "text-[13px] font-semibold" : "text-[11.5px] font-medium"} ${color}`}>
        {prefix}
        {node.title}
      </span>
      {node.isNew && <span className="rounded-[4px] bg-intent px-1 text-[9.5px] leading-[15px] font-bold text-white">新</span>}
      <span className="text-[11px] text-ink-3">{describeNode(node)}</span>
    </motion.button>
  );
}

function Breadcrumb({ path, onPick }: { path: KeelNode[]; onPick(id: string): void }) {
  if (path.length < 2) return null;
  return (
    <nav aria-label="龙骨层级" className="panel absolute top-3 left-3 z-10 flex items-center gap-1 rounded-full px-2 py-1 text-[12.5px]">
      <CornerUpLeft size={13} strokeWidth={1.75} className="mx-1 text-ink-3" aria-hidden="true" />
      {path.map((node, i) => {
        const last = i === path.length - 1;
        const label = i === 0 ? "主龙骨" : `${node.tag ? `${node.tag} ` : ""}${node.lane === "side" ? "支线 · " : node.lane === "experiment" ? "试验 · " : ""}${node.title}`;
        return (
          <span key={node.id} className="flex items-center gap-1">
            {i > 0 && <ChevronRight size={13} className="text-ink-3" aria-hidden="true" />}
            {last ? (
              <span aria-current="page" className="px-1.5 font-semibold">
                {label}
              </span>
            ) : (
              <button type="button" className="rounded-full px-1.5 text-ink-2 hover:bg-ink/5 hover:text-ink" onClick={() => onPick(node.id)}>
                {label}
              </button>
            )}
          </span>
        );
      })}
      <span className="ml-1 pr-1 text-[11px] text-ink-3">Esc 退回</span>
    </nav>
  );
}

function HeadCard({ focus, isRoot, onOpen }: { focus: KeelNode; isRoot: boolean; onOpen(el: HTMLElement): void }) {
  const tone = focus.lane === "side" ? "border-side" : focus.lane === "experiment" ? "border-experiment" : "border-intent";
  return (
    <button
      type="button"
      onClick={(e) => onOpen(e.currentTarget)}
      disabled={!focus.itemId}
      className={`absolute w-[150px] rounded-[12px] border-[1.5px] bg-surface px-3 py-2 text-left shadow-[0_0_0_5px_rgb(67_56_202/0.07),var(--shadow-float)] disabled:cursor-default ${tone}`}
      style={{ left: 0, top: -31 }}
    >
      <span className="flex items-center gap-1 text-[10.5px] font-medium text-intent">
        <Compass size={11} strokeWidth={2} aria-hidden="true" />
        {isRoot ? "原始构想" : focus.tag ? `${focus.tag} · 从这里钻进来` : "从这里钻进来"}
      </span>
      <span className="mt-0.5 line-clamp-2 block text-[12.5px] leading-[1.35] font-semibold">{focus.title}</span>
    </button>
  );
}

function Vertebra({ v, transition, appear, highlighted, onPress }: { v: LVertebra; transition: object; appear: number | null; highlighted: boolean; onPress(el: HTMLElement): void }) {
  const node = v.node;
  const size = NODE_SIZE[Math.min(v.depth, NODE_SIZE.length - 1)]!;
  const label = v.label;
  const deep = node.children.length > 0 || node.branches.length > 0;
  const place =
    label?.side === "left"
      ? { right: size + 5, top: "50%", translate: "0 -50%", textAlign: "right" as const }
      : label?.side === "right"
        ? { left: size + 5, top: "50%", translate: "0 -50%" }
        : { left: "50%", top: size + 4, translate: "-50% 0", textAlign: "center" as const };
  return (
    <motion.button
      type="button"
      initial={appear === null ? false : { opacity: 0, scale: 0.4, x: v.x - size / 2, y: v.y - size / 2 }}
      animate={{ opacity: 1, scale: 1, x: v.x - size / 2, y: v.y - size / 2 }}
      exit={appear === null ? undefined : { opacity: 0, scale: 0.4, transition: { duration: 0.15 } }}
      transition={{ ...transition, opacity: { duration: 0.3, delay: appear ?? 0 }, scale: { type: "spring", stiffness: 260, damping: 18, delay: appear ?? 0 } }}
      onClick={(e) => onPress(e.currentTarget)}
      aria-label={`${node.title}：${describeNode(node)}${deep ? "，钻进去" : ""}`}
      aria-hidden={v.self || undefined}
      tabIndex={v.self ? -1 : undefined}
      title={`${node.title} · ${describeNode(node)}${deep ? " · 点击钻进去" : ""}`}
      className="group absolute top-0 left-0"
      style={{ width: size, height: size }}
    >
      <Bone node={node} size={size} highlighted={highlighted} />
      {label && (
        <span
          className={`absolute truncate text-[11px] leading-[14px] whitespace-nowrap ${label.muted ? "text-ink-3" : "text-ink-2"} group-hover:text-ink`}
          style={{ ...place, maxWidth: label.width }}
        >
          {label.text}
          {deep && <span className="ml-0.5 text-intent">›</span>}
        </span>
      )}
    </motion.button>
  );
}

/** A vertebra: a rounded bone, not a dot. Who holds it rides on it in their colour. */
function Bone({ node, size, highlighted }: { node: KeelNode; size: number; highlighted: boolean }) {
  const ring = highlighted ? "outline-2 outline-offset-2 outline-intent" : "";
  const base = `relative grid shrink-0 place-items-center rounded-full ${ring}`;
  const style = { width: size, height: size };
  if (node.state === "done")
    return (
      <span className={`${base} border-[1.5px] border-write/55 bg-[#f3faf6] text-write`} style={style}>
        <Check size={size * 0.55} strokeWidth={2.6} aria-hidden="true" />
      </span>
    );
  if (node.state === "abandoned")
    return (
      <span className={`${base} border-[1.5px] border-line-strong bg-surface-muted text-ink-3`} style={style}>
        <X size={size * 0.55} strokeWidth={2.4} aria-hidden="true" />
      </span>
    );
  if ((node.state === "running" || node.state === "claimed") && node.owner) {
    const color = agentColor(node.owner);
    return (
      <span
        className={`${base} border-2 font-bold text-white ${node.ownerLabel ? "border-dashed border-side" : "border-surface"}`}
        style={{
          ...style,
          fontSize: size >= 18 ? 9 : 0,
          background: color,
          boxShadow: `0 0 0 1px var(--color-line)${node.state === "running" ? `, 0 0 0 3px color-mix(in srgb, ${color} 25%, transparent)` : ""}`,
        }}
      >
        {size >= 18 ? (node.ownerLabel ?? initialsOf(node.owner)) : null}
        {node.state === "running" && (
          <span aria-hidden="true" className="keel-breathe absolute -inset-[5px] rounded-full border-2" style={{ borderColor: `color-mix(in srgb, ${color} 35%, transparent)` }} />
        )}
      </span>
    );
  }
  const todo =
    node.lane === "experiment"
      ? "border-[1.5px] border-dashed border-experiment bg-attention-soft"
      : node.lane === "side"
        ? "border-[1.5px] border-dashed border-side bg-surface"
        : "border-[1.5px] border-dashed border-ink-3/70 bg-surface";
  return <span className={`${base} ${todo}`} style={style} />;
}
