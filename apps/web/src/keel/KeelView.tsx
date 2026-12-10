import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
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
import { layoutKeel, type KeelLayout, type LVertebra, type Tone } from "./layout";
import { KeelRail } from "./KeelRail";
import { ReplayBar } from "./ReplayBar";

const RAIL_W = 296;

const STROKE: Record<Tone, { stroke: string; width: number; dash?: string; opacity?: number }> = {
  spine: { stroke: "var(--color-ink)", width: 3 },
  "spine-future": { stroke: "var(--color-ink-3)", width: 2, dash: "6 6" },
  rib: { stroke: "var(--color-ink)", width: 2.2 },
  "rib-future": { stroke: "var(--color-ink-3)", width: 1.6, dash: "4 4" },
  "rib-past": { stroke: "var(--color-ink-3)", width: 1.6 },
  side: { stroke: "var(--color-side)", width: 2.2 },
  "side-plan": { stroke: "var(--color-side)", width: 1.6, dash: "4 4" },
  experiment: { stroke: "var(--color-experiment)", width: 1.8, dash: "5 4" },
  twig: { stroke: "var(--color-side)", width: 1.3, opacity: 0.6 },
};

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
  const [selected, setSelected] = useState<string | null>(null);
  const [highlight, setHighlight] = useState<Set<string>>(() => new Set());

  const layout = useMemo(
    () => layoutKeel(focus, { toggled, selected, describe: describeNode }),
    [focus, toggled, selected],
  );

  const drill = useCallback((node: KeelNode) => {
    if (node.children.length === 0 && node.branches.length === 0) return;
    setFocusId(node.id);
    setSelected(null);
    setToggled(new Set());
  }, []);
  const climb = useCallback(() => {
    if (path.length < 2) return false;
    setFocusId(path[path.length - 2]!.id);
    setSelected(null);
    setToggled(new Set());
    return true;
  }, [path]);

  /* ───── camera ───── */
  const stageRef = useRef<HTMLDivElement>(null);
  const [cam, setCam] = useState<Camera>({ x: 40, y: 300, k: 1 });
  const fit = useCallback(
    (l: KeelLayout, anchorX?: number) => {
      const el = stageRef.current;
      if (!el) return;
      const w = el.clientWidth - RAIL_W - 24;
      const h = el.clientHeight;
      const { minX, maxX, minY, maxY } = l.bounds;
      // Shrink a little to show the whole level when that keeps text readable; otherwise frame "now".
      const k = Math.max(0.6, Math.min(1, (h - 40) / (maxY - minY), Math.max(0.8, (w - 48) / (maxX - minX))));
      const content = (maxX - minX) * k;
      let x: number;
      if (content <= w - 48) x = 24 + (w - 48 - content) / 2 - minX * k;
      else {
        const focusX = anchorX ?? l.now?.x ?? 0;
        x = Math.min(24 - minX * k, w * 0.38 - focusX * k);
        x = Math.max(x, w - 24 - maxX * k);
      }
      const y = h / 2 - ((minY + maxY) / 2) * k;
      setCam({ x, y, k });
    },
    [],
  );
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
      const inView = layout.vertebrae.find((v) => v.node.id === id);
      if (inView) {
        const el = stageRef.current;
        if (el) setCam((c) => ({ ...c, x: (el.clientWidth - RAIL_W) / 2 - inView.x * c.k, y: el.clientHeight / 2 - inView.y * c.k }));
      } else {
        // Deeper than the two open levels: drill to its parent first.
        const p = findPath(tree.root, id);
        if (p && p.length >= 2) setFocusId(p[p.length - 2]!.id);
      }
      setHighlight(new Set([id]));
    },
    [layout, tree],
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
      if (selected) setSelected(null);
      else climb();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selected, climb]);

  const onVertebra = (v: LVertebra, el: HTMLElement) => {
    const node = v.node;
    const isRib = focus.children.includes(node);
    if (isRib && node.children.length > 0) {
      setToggled((prev) => {
        const next = new Set(prev);
        if (next.has(node.id)) next.delete(node.id);
        else next.add(node.id);
        return next;
      });
      return;
    }
    if (node.children.length > 0) {
      setSelected((s) => (s === node.id ? null : node.id));
      return;
    }
    if (node.itemId) ui.openItem(node.itemId, { returnFocus: el });
    else setSelected((s) => (s === node.id ? null : node.id));
  };

  const t = reduce ? { duration: 0 } : { type: "spring" as const, stiffness: 170, damping: 26 };
  const { minX, minY, maxX, maxY } = layout.bounds;
  const live = replaySeq === null;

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
        <Breadcrumb path={path} onPick={(id) => { setFocusId(id); setSelected(null); setToggled(new Set()); }} />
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
              {layout.paths.map((p) => {
                const s = STROKE[p.tone];
                return (
                  <motion.path
                    key={p.key}
                    initial={false}
                    animate={{ d: p.d }}
                    transition={t}
                    fill="none"
                    stroke={s.stroke}
                    strokeWidth={s.width}
                    strokeDasharray={s.dash}
                    strokeLinecap="round"
                    opacity={s.opacity}
                  />
                );
              })}
              {layout.markers.map((m) => {
                const color = m.lane === "side" ? "var(--color-side)" : "var(--color-experiment)";
                if (m.kind === "cross")
                  return <path key={m.key} d={`M${m.x - 4} ${m.y - 4}l8 8M${m.x + 4} ${m.y - 4}l-8 8`} stroke={color} strokeWidth={1.6} />;
                return (
                  <circle
                    key={m.key}
                    cx={m.x}
                    cy={m.y}
                    r={m.kind === "fork" ? 4 : 4.5}
                    fill={m.filled ? color : "var(--color-surface)"}
                    stroke={color}
                    strokeWidth={1.6}
                  />
                );
              })}
            </svg>

            <HeadCard focus={focus} isRoot={path.length === 1} onOpen={(el) => focus.itemId && ui.openItem(focus.itemId, { returnFocus: el })} />

            {layout.collapsed.map((c) => (
              <div
                key={c.key}
                className="pointer-events-none absolute text-center text-[10.5px] leading-[1.35] font-semibold text-ink-3"
                style={{ left: c.x - c.label.width / 2, top: c.y, width: c.label.width }}
              >
                {c.label.line1}
                {c.label.line2 && <div className="font-normal">{c.label.line2}</div>}
              </div>
            ))}

            {layout.ribHeads.map((h) => (
              <motion.button
                key={h.key}
                type="button"
                initial={false}
                animate={{ x: h.x, y: h.y }}
                transition={t}
                onClick={() => drill(h.node)}
                className="absolute top-0 left-0 flex items-center gap-2 rounded-[8px] px-1.5 py-1 whitespace-nowrap hover:bg-ink/[0.04]"
                title="钻进去，以它为主龙骨"
              >
                <span
                  className={`rounded-[5px] px-1.5 py-px text-[10.5px] font-bold ${h.future ? "border border-dashed border-ink-3/60 bg-surface text-ink-2" : "bg-ink text-white"}`}
                >
                  {h.node.tag ?? "·"}
                </span>
                <b className="text-[13.5px] font-semibold">{h.node.title}</b>
                <span className="text-[11px] text-ink-3 tabular-nums">
                  {h.done} / {h.total}
                </span>
              </motion.button>
            ))}

            {layout.branchHeads.map((b) => (
              <motion.button
                key={b.key}
                type="button"
                initial={false}
                animate={{ x: b.x, y: b.y }}
                transition={t}
                onClick={() => drill(b.node)}
                className="absolute top-0 left-0 rounded-[8px] px-1.5 py-0.5 text-left whitespace-nowrap hover:bg-ink/[0.04]"
                title="钻进这条小龙骨"
              >
                <span className={`block text-[12.5px] font-semibold ${b.node.lane === "side" ? "text-side" : "text-experiment"}`}>
                  {b.node.lane === "side" ? "支线" : "试验"} · {b.node.title}
                </span>
                {b.node.caption && <span className="block text-[11px] text-ink-3">{b.node.caption}</span>}
              </motion.button>
            ))}

            {layout.vertebrae.map((v) => (
              <Vertebra
                key={v.key}
                v={v}
                transition={t}
                selected={selected === v.node.id}
                highlighted={highlight.has(v.node.id)}
                onPress={(el) => onVertebra(v, el)}
                onDrill={() => drill(v.node)}
              />
            ))}

            {layout.now && (
              <div
                className="pointer-events-none absolute flex items-center gap-1.5 rounded-full bg-intent px-2.5 py-0.5 text-[11px] font-semibold whitespace-nowrap text-white"
                style={{ left: layout.now.x - 12, top: layout.now.y }}
              >
                <span className="size-1.5 rounded-full bg-white" />
                {live ? "现在" : "回放中"}
              </div>
            )}

            <div className="pointer-events-none absolute" style={{ left: layout.goal.x - 9, top: -9 }}>
              <div className="size-[18px] rotate-45 rounded-[3px] border-[1.5px] border-dashed border-ink-3 bg-surface" />
            </div>
            <div className="pointer-events-none absolute w-[110px] text-center text-[11px] text-ink-3" style={{ left: layout.goal.x - 55, top: 16 }}>
              {path.length === 1 ? (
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

        <button
          type="button"
          className="btn absolute bottom-3 left-3 z-10 shadow-[var(--shadow-float)]"
          onClick={() => fit(layout)}
          title="把镜头带回现在"
        >
          <LocateFixed size={14} strokeWidth={1.75} aria-hidden="true" />
          定位现在
        </button>

        <KeelRail tree={tree} focus={focus} onLocate={locate} width={RAIL_W} />
      </div>

      <ReplayBar
        disabled={sample}
        history={ledger}
        loading={loadingHistory}
        lastSeq={lastSeq}
        value={replaySeq}
        onActivate={loadHistory}
        onSeek={setReplaySeq}
      />
    </div>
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

function Vertebra({
  v,
  transition,
  selected,
  highlighted,
  onPress,
  onDrill,
}: {
  v: LVertebra;
  transition: object;
  selected: boolean;
  highlighted: boolean;
  onPress(el: HTMLElement): void;
  onDrill(): void;
}) {
  const node = v.node;
  const r = v.size === "sm" ? 7 : 11;
  const label = v.label;
  const aria = `${node.title}：${describeNode(node)}${node.children.length ? `，含 ${node.children.length} 项，双击钻进去` : ""}`;
  return (
    <motion.button
      type="button"
      initial={false}
      animate={{ x: v.x - r, y: v.y - r }}
      transition={transition}
      onClick={(e) => onPress(e.currentTarget)}
      onDoubleClick={(e) => {
        e.preventDefault();
        onDrill();
      }}
      aria-label={aria}
      aria-pressed={node.children.length > 0 ? selected : undefined}
      title={label ? undefined : `${node.title} · ${describeNode(node)}`}
      className={`group absolute top-0 left-0 flex items-center gap-[7px] rounded-full whitespace-nowrap ${
        label && selected ? "rounded-[7px] bg-surface pr-2 shadow-[0_0_0_1px_var(--color-intent),0_0_0_4px_rgb(67_56_202/0.1)]" : ""
      }`}
    >
      <Dot node={node} size={r * 2} lane={v.lane} highlighted={highlighted} />
      {label && (
        <span
          className={`flex items-center gap-[7px] ${v.size === "sm" ? "text-[11.5px] text-ink-2" : "text-[12.5px]"} ${label.muted ? "text-ink-3" : "text-ink"} group-hover:underline group-hover:decoration-line-strong group-hover:underline-offset-2`}
          style={{ height: r * 2 }}
        >
          {label.text}
          {node.isNew && <span className="rounded-[4px] bg-intent px-1 text-[9.5px] leading-[15px] font-bold text-white">新</span>}
          {label.meta && <span className="text-[11px] text-ink-3">{label.meta}</span>}
        </span>
      )}
    </motion.button>
  );
}

function Dot({ node, size, lane, highlighted }: { node: KeelNode; size: number; lane: KeelNode["lane"]; highlighted: boolean }) {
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
        className={`${base} border-2 text-[9px] font-bold text-white ${node.ownerLabel ? "border-dashed border-side" : "border-surface"}`}
        style={{ ...style, background: color, boxShadow: `0 0 0 1px var(--color-line)${node.state === "running" ? `, 0 0 0 3px color-mix(in srgb, ${color} 25%, transparent)` : ""}` }}
      >
        {size >= 20 ? (node.ownerLabel ?? initialsOf(node.owner)) : null}
        {node.state === "running" && (
          <span aria-hidden="true" className="keel-breathe absolute -inset-[5px] rounded-full border-2" style={{ borderColor: `color-mix(in srgb, ${color} 35%, transparent)` }} />
        )}
      </span>
    );
  }
  const todo =
    lane === "experiment"
      ? "border-[1.5px] border-dashed border-experiment bg-attention-soft"
      : lane === "side"
        ? "border-[1.5px] border-dashed border-side bg-surface/80"
        : "border-[1.5px] border-dashed border-ink-3/70 bg-surface/80";
  return <span className={`${base} ${todo}`} style={style} />;
}

