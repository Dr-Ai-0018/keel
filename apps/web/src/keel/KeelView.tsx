import { t, useLanguage } from "../lib/i18n";
import { LocateFixed } from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Tip } from "../app/Tip";
import { SegmentedControl } from "../ui/SegmentedControl";
import { useNarrow, useUi } from "../app/ui";
import { useSociety } from "../store/society";
import { DragonAtlas } from "./atlas/DragonAtlas";
import { BoneDefs, DragonHead, KeyVertebra, Knuckle, LANE_COLOR, Pearl, Spine, boneLook } from "./bones";
import { describeNode } from "./describe";
import { KeelRail } from "./KeelRail";
import { layoutKeel, type LStage } from "./layout";
import { findPath, type KeelNode, type KeelTree } from "./model";
import { ReplayBar } from "./ReplayBar";
import { Breadcrumb, Grow, HeadCard, LaneLabel, StageBone, Vertebra } from "./RoadmapNodes";
import { sampleKeel } from "./sample";
import { CURRENT_ID, deriveFromBoard, snapshotAt } from "./source";
import { useRoadmapCamera } from "./useRoadmapCamera";
import { useRoadmapReplay } from "./useRoadmapReplay";

const growDelay = (order: number, depth: number) => Math.min(order, 10) * 0.045 + Math.max(0, depth - 1) * 0.14;
const MARK = LANE_COLOR;
/** Two ways to look at the same keel: the working structure, or the whole dragon at a glance. */
type Look = "structure" | "atlas";
const LOOK_KEY = "keel.look";
function useLook(): [Look, (l: Look) => void] {
  const [look, setLook] = useState<Look>(() => (localStorage.getItem(LOOK_KEY) === "atlas" ? "atlas" : "structure"));
  const set = useCallback((l: Look) => {
    localStorage.setItem(LOOK_KEY, l);
    setLook(l);
  }, []);
  return [look, set];
}

function useSampleMode(): boolean {
  return useMemo(() => new URLSearchParams(window.location.search).get("keel") === "sample", []);
}

export function KeelView() {
  const ui = useUi();
  const language = useLanguage();
  const svgId = useId().replace(/:/g, "");
  const reduce = useReducedMotion();
  const sample = useSampleMode();
  const [look, setLook] = useLook();
  const items = useSociety((s) => s.items);
  const running = useSociety((s) => s.running);
  const lastSeq = useSociety((s) => s.lastSeq);
  const liveEvents = useSociety((s) => s.events);

  const { ledger, loadingHistory, replaySeq, setReplaySeq, loadHistory } = useRoadmapReplay(liveEvents);

  const tree: KeelTree = useMemo(() => {
    if (sample) return sampleKeel();
    if (replaySeq !== null && ledger) {
      const snap = snapshotAt(items, ledger, replaySeq);
      return deriveFromBoard(snap.items, snap.running);
    }
    return deriveFromBoard(items, running);
  }, [sample, items, running, ledger, replaySeq, language]);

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

  const { stageRef, cam, setCam, fit, onPointerDown, onPointerMove, onPointerUp } = useRoadmapCamera(layout, focus.id, look);

  // The assistant floats over the right column; the overview starts below it instead of under it.
  const narrow = useNarrow();
  const [railTop, setRailTop] = useState(80);
  useEffect(() => {
    const dock = ui.secretaryAnchor.current?.closest("aside");
    if (!dock) return;
    const place = () => setRailTop(dock.hidden ? 12 : dock.offsetTop + dock.offsetHeight + 12);
    const observer = new ResizeObserver(place);
    observer.observe(dock);
    place();
    return () => observer.disconnect();
  }, [ui.secretaryAnchor]);

  const locate = useCallback(
    (id: string) => {
      const inView = layout.vertebrae.find((v) => v.node.id === id) ?? layout.lanes.find((l) => l.node.id === id);
      if (inView) {
        const el = stageRef.current;
        if (el) setCam((c) => ({ ...c, x: el.clientWidth / 2 - inView.x * c.k, y: el.clientHeight / 2 - inView.y * c.k }));
      } else {
        // Deeper than what is open here: drill to its parent first.
        const p = findPath(tree.root, id);
        if (p && p.length >= 2) goTo(p[p.length - 2]!.id);
      }
      setHighlight(new Set([id]));
    },
    [layout, tree, goTo],
  );

  // "Cards not on the keel": go to the top level, open the "当前任务" stage and bring it in.
  // Runs after the framing above, so it wins over a re-frame caused by climbing to the root.
  const [reveal, setReveal] = useState<string | null>(null);
  const revealLoose = useCallback(() => {
    if (focus.id !== tree.root.id) goTo(tree.root.id);
    setReveal(CURRENT_ID);
  }, [focus.id, tree.root.id, goTo]);
  useLayoutEffect(() => {
    if (!reveal || look !== "structure") return;
    const s = layout.stages.find((st) => st.node.id === reveal);
    if (!s) return; // still climbing to the level that has it
    if (s.folded) {
      setToggled((prev) => {
        const next = new Set(prev);
        if (next.has(reveal)) next.delete(reveal);
        else next.add(reveal);
        return next;
      });
      return;
    }
    setReveal(null);
    const el = stageRef.current;
    // Its capsule near the left edge, its ribs opening to the right of it.
    if (el) setCam((c) => ({ ...c, x: 60 - (s.x - 40) * c.k }));
    // Focus lands on its first card (not the capsule, where Enter would fold it again).
    const first = s.node.children[0] ?? s.node.branches[0];
    if (first) el?.querySelector<HTMLElement>(`[data-node="${CSS.escape(first.id)}"]:not([aria-hidden="true"])`)?.focus({ preventScroll: true });
  }, [reveal, layout, look]);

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

  const transition = reduce ? { duration: 0 } : { type: "spring" as const, stiffness: 170, damping: 26 };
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
    <div className="grid h-full grid-rows-[minmax(0,2fr)_minmax(0,1fr)_auto] md:grid-cols-[minmax(0,1fr)_320px] md:grid-rows-[minmax(0,1fr)_auto]">
      <div
        ref={stageRef}
        data-look={look}
        className={`keel-stage relative min-h-0 min-w-0 overflow-hidden max-md:mt-16 ${look === "structure" ? "cursor-grab active:cursor-grabbing" : ""}`}
        style={{ backgroundPosition: `${cam.x}px ${cam.y}px`, backgroundSize: `${22 * cam.k}px ${22 * cam.k}px` }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        role="region"
        aria-label={t("keelView.roadmapTasks")}
      >
        {look === "atlas" && (
          <div className="absolute inset-0 p-6">
            <DragonAtlas
              tree={tree}
              onSelect={(id) => {
                // A milestone picked on the dragon opens in the structure, drilled into.
                setLook("structure");
                goTo(id);
              }}
            />
          </div>
        )}
        {look === "structure" && (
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
              // Zoomed out, names are drawn a little larger so they stay readable on screen.
              style={{ transform: `translate(${cam.x}px, ${cam.y}px) scale(${cam.k})`, ["--label-scale" as string]: Math.min(1.25, Math.max(1, 1 / cam.k)) }}
            >
              <svg
                aria-hidden="true"
                className="pointer-events-none absolute overflow-visible"
                style={{ left: minX, top: minY, width: maxX - minX, height: maxY - minY }}
                viewBox={`${minX} ${minY} ${maxX - minX} ${maxY - minY}`}
              >
                <BoneDefs id={svgId} />
                <Spine from={layout.spine.from} solidTo={layout.spine.solidTo} to={layout.spine.to} head={layout.head} id={svgId} />
                <AnimatePresence>
                  {layout.paths.map((p) => {
                    return (
                      <Grow
                        key={p.key}
                        origin={p.origin}
                        delay={handoff() + growDelay(p.order, p.depth)}
                        leaveDelay={p.depth >= 3 ? 0 : 0.12}
                        still={!!reduce}
                      >
                        <>
                          <motion.path initial={false} animate={{ d: p.d }} transition={transition} {...(boneLook(p, svgId) as object)} />
                          {p.ridge && p.tone !== "rib-plan" && p.tone !== "side-plan" && (
                            <motion.path initial={false} animate={{ d: p.ridge }} transition={transition} fill="none" stroke="var(--color-surface)" strokeWidth={p.depth === 1 ? 1.6 : 1.1} strokeLinecap="round" opacity={0.75} />
                          )}
                        </>
                      </Grow>
                    );
                  })}
                </AnimatePresence>
                {layout.markers.map((m) => {
                  const color = MARK[m.tone];
                  if (m.kind === "cross")
                    return <path key={m.key} d={`M${m.x - 4} ${m.y - 4}l8 8M${m.x + 4} ${m.y - 4}l-8 8`} stroke={color} strokeWidth={1.6} />;
                  if (m.kind === "joint" && (m.r ?? 3) >= 5) return <KeyVertebra key={m.key} x={m.x} y={m.y} id={svgId} />;
                  if (m.kind === "joint") return <Knuckle key={m.key} x={m.x} y={m.y} r={m.r ?? 3} />;
                  if (m.kind === "stage-end")
                    return <path key={m.key} d={`M${m.x} -11 V11`} stroke="var(--color-ink-3)" strokeWidth={1.4} strokeLinecap="round" opacity={0.7} />;
                  return <circle key={m.key} cx={m.x} cy={m.y} r={3.2} fill={m.filled ? color : "var(--color-surface)"} stroke={color} strokeWidth={1.4} />;
                })}
                <DragonHead x={layout.head} transition={transition} id={svgId} />
                <Pearl x={layout.goal.x} id={svgId} />
              </svg>

              <HeadCard focus={focus} isRoot={isRoot} onOpen={(el) => focus.itemId && ui.openItem(focus.itemId, { returnFocus: el })} />

              {layout.stages.map((s) => (
                <StageBone key={s.key} s={s} live={live} transition={transition} onPress={() => onStage(s)} onDrill={() => drill(s.node)} />
              ))}

              <AnimatePresence>
                {layout.lanes.map((l) => (
                  <LaneLabel
                    key={l.key}
                    l={l}
                    transition={transition}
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
                    transition={transition}
                    appear={reduce ? null : handoff() + growDelay(v.order, v.depth) + 0.18}
                    highlighted={highlight.has(v.node.id)}
                    onPress={(el) => press(v.node, el)}
                  />
                ))}
              </AnimatePresence>

              <div className="pointer-events-none absolute w-[120px] text-center text-meta text-ink-3" style={{ left: layout.goal.x - 60, top: 28 }}>
                {isRoot ? (
                  <>
                    <b className="block text-label text-ink">{tree.goal.title}</b>
                    {tree.goal.caption}
                  </>
                ) : (
                  <>
                    <b className="block text-label text-ink">{t("keelView.completion")}</b>
                    {focus.lane === "main" ? t("keelView.returnToTheParentLevelWhenComplete") : focus.lane === "side" ? t("keelView.mergeIntoMain") : t("keelView.abandonWithoutMerging")}
                  </>
                )}
              </div>
            </div>
          </motion.div>
        </AnimatePresence>
        )}

        {/* Kept at the top so the bottom edge has room for the replay bar and the activity log. */}
        <div className="absolute top-3 left-3 z-10 flex max-w-[calc(100%-24px)] flex-wrap items-center gap-2">
          <span className="rounded-[var(--radius-control)] bg-surface shadow-[var(--shadow-float)]">
            <SegmentedControl
              aria-label={t("keelView.roadmapDisplay")}
              value={look}
              onChange={setLook}
              segments={(["structure", "atlas"] as const).map((l) => ({
                value: l,
                label: l === "structure" ? t("keelView.structure") : t("keelView.illustration"),
                wrap: (button) => (
                  <Tip content={l === "structure" ? t("keelView.exploreTheTaskHierarchy") : t("keelView.viewTheFullRoadmap")} side="bottom">
                    {button as React.ReactElement}
                  </Tip>
                ),
              }))}
            />
          </span>
          {look === "structure" && (
            <button type="button" className="btn shadow-[var(--shadow-float)]" onClick={() => fit(layout)}>
              <LocateFixed size={14} strokeWidth={1.75} aria-hidden="true" />
              {t("keelView.locateCurrentTasks")}
            </button>
          )}
          {look === "structure" && <Breadcrumb path={path} onPick={goTo} />}
        </div>

      </div>
      <KeelRail tree={tree} focus={focus} top={narrow ? 0 : railTop} onLocate={locate} onRevealLoose={revealLoose} />

      {/* With the activity log open the roadmap keeps its height: the replay bar folds away until it closes. */}
      <ReplayBar hidden={ui.activityOpen && replaySeq === null} disabled={sample} history={ledger} loading={loadingHistory} lastSeq={lastSeq} value={replaySeq} onActivate={loadHistory} onSeek={setReplaySeq} />
    </div>
  );
}
