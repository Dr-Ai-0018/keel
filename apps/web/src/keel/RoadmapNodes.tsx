import { formatNumber, t } from "../lib/i18n";
import { Check, ChevronRight, Compass, CornerUpLeft, Eye, X } from "lucide-react";
import { animate, motion, useMotionValue, useMotionValueEvent, usePresence } from "motion/react";
import { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import { Tip } from "../app/Tip";
import { agentColor, initialsOf } from "../lib/labels";
import { describeNode } from "./describe";
import { type LLane, type LStage, type LVertebra } from "./layout";
import { type KeelNode } from "./model";
import { BREATHE_PERIOD, phaseFromId } from "../lib/phase";

const NODE_SIZE = [22, 18, 15, 12, 11];
/** Bones grow out of the spine one after another, then their twigs, then the names. */
const GROW_EASE = [0.22, 1, 0.36, 1] as const;

/**
 * A bone grows out of its root: scaled about that point in the drawing's own
 * coordinates (an SVG transform attribute, so no CSS transform-box guesswork),
 * and shrinks back into it when it leaves.
 */
export function Grow({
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

export function StageBone({ s, live, transition, onPress, onDrill }: { s: LStage; live: boolean; transition: object; onPress(): void; onDrill(): void }) {
  const look =
    s.when === "current"
      ? "bg-ink text-white shadow-[0_0_0_4px_color-mix(in_srgb,var(--color-ink)_10%,transparent)]"
      : s.when === "past"
        ? "border border-write/45 bg-surface text-ink-2"
        : "border border-dashed border-ink-3/60 bg-surface text-ink-2";
  const deep = s.node.children.length > 0;
  const name = `${s.node.tag ?? ""} ${s.node.title}`.trim();
  const hint = s.folded ? t("roadmapNodes.expandSection") : t("roadmapNodes.collapseSection");
  return (
    <motion.div
      initial={false}
      animate={{ x: s.x, y: -12 }}
      transition={transition}
      className={`absolute top-0 left-0 flex h-6 items-center rounded-[7px] text-label whitespace-nowrap ${look}`}
      style={{ width: s.width }}
    >
      <Tip content={hint}>
      <button
        type="button"
        onClick={onPress}
        aria-expanded={deep ? !s.folded : undefined}
        aria-label={`${name}${t("common.comma")}${formatNumber(s.done)}/${formatNumber(s.total)}${t("common.comma")}${hint}`}
        className="flex h-full flex-1 items-center justify-center gap-1.5 rounded-[7px] pl-2.5"
      >
        {s.when === "past" && <Check size={12} strokeWidth={2.6} className="text-write" aria-hidden="true" />}
        {s.when === "current" && <span className="text-meta font-semibold opacity-85">{live ? t("roadmapNodes.now") : t("roadmapNodes.replay")}</span>}
        <b className="font-semibold">{s.node.tag}</b>
        <span>{s.node.title}</span>
        <span className={`text-meta tabular-nums ${s.when === "current" ? "opacity-75" : "text-ink-3"}`}>
          {formatNumber(s.done)}/{formatNumber(s.total)}
        </span>
      </button>
      </Tip>
      {deep && (
        <Tip content={t("roadmapNodes.exploreSubtasks")}>
          <button
            type="button"
            onClick={onDrill}
            aria-label={t("roadmapNodes.exploreNamedTask", { value1: name })}
            className={`grid h-full w-[22px] shrink-0 place-items-center rounded-r-[7px] ${s.when === "current" ? "hover:bg-white/15" : "hover:bg-ink/5"}`}
          >
            <ChevronRight size={13} strokeWidth={2} aria-hidden="true" />
          </button>
        </Tip>
      )}
    </motion.div>
  );
}

export function LaneLabel({ l, transition, appear, highlighted, onPress }: { l: LLane; transition: object; appear: number | null; highlighted: boolean; onPress(el: HTMLElement): void }) {
  const node = l.node;
  const color = node.lane === "side" ? "text-side" : node.lane === "experiment" ? "text-experiment" : node.state === "todo" ? "text-ink-2" : "text-ink";
  const prefix = node.lane === "side" ? t("roadmapNodes.branch") : node.lane === "experiment" ? t("roadmapNodes.experiment") : "";
  const deep = node.children.length > 0 || node.branches.length > 0;
  // The name may be cut short on the bone; the full one is always a hover away.
  const full = [`${prefix}${node.title} · ${describeNode(node)}`, node.caption, deep ? t("roadmapNodes.clickToExploreSubtasks") : null].filter(Boolean).join("\n");
  return (
    <Tip content={full}>
    <motion.button
      type="button"
      initial={appear === null ? false : { opacity: 0, x: l.x, y: l.y }}
      animate={{ opacity: 1, x: l.x, y: l.y }}
      exit={appear === null ? undefined : { opacity: 0, transition: { duration: 0.15 } }}
      transition={{ ...transition, opacity: { duration: 0.35, delay: appear ?? 0 } }}
      onClick={(e) => onPress(e.currentTarget)}
      data-node={node.id}
      data-state={node.state}
      aria-label={`${prefix}${node.title}${t("common.separator")}${describeNode(node)}${deep ? t("roadmapNodes.subtaskHint") : ""}`}
      className={`absolute top-0 left-0 flex min-h-5 items-center gap-1.5 leading-[1.3] rounded-[6px] bg-canvas/85 px-1 whitespace-nowrap hover:bg-ink/[0.05] ${highlighted ? "outline-2 outline-intent" : ""}`}
      style={{ translate: l.anchor === "right" ? "0 -50%" : l.anchor === "above" ? "-50% calc(-100% - 6px)" : "-50% 6px" }}
    >
      <span
        className={`max-w-[240px] truncate ${l.depth === 1 ? "font-semibold" : "font-medium"} ${color}`}
        style={{ fontSize: `calc(var(${l.depth === 1 ? "--text-body" : "--text-label"}) * var(--label-scale, 1))` }}
      >
        {prefix}
        {node.title}
      </span>
      {node.isNew && <span className="rounded-[4px] bg-intent px-1 text-meta leading-[15px] font-bold text-white">{t("roadmapNodes.new")}</span>}
      {/* The bone already shows the state and the hint spells it out; only progress through the
          tasks below is added, so neighbouring names do not run into each other. */}
      {deep && <span className="text-ink-2" style={{ fontSize: "calc(var(--text-label) * var(--label-scale, 1))" }}>{describeNode(node)}</span>}
    </motion.button>
    </Tip>
  );
}

export function Breadcrumb({ path, onPick }: { path: KeelNode[]; onPick(id: string): void }) {
  if (path.length < 2) return null;
  return (
    <nav aria-label={t("roadmapNodes.roadmapHierarchy")} className="panel flex h-8 items-center gap-1 rounded-full px-2 text-body shadow-[var(--shadow-float)]">
      <CornerUpLeft size={13} strokeWidth={1.75} className="mx-1 text-ink-3" aria-hidden="true" />
      {path.map((node, i) => {
        const last = i === path.length - 1;
        const label = i === 0 ? t("roadmapNodes.projectRoadmap") : `${node.tag ? `${node.tag} ` : ""}${node.lane === "side" ? t("roadmapNodes.branch") : node.lane === "experiment" ? t("roadmapNodes.experiment") : ""}${node.title}`;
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
      <span className="ml-1 pr-1 text-meta text-ink-3">{t("roadmapNodes.escToGoBack")}</span>
    </nav>
  );
}

export function HeadCard({ focus, isRoot, onOpen }: { focus: KeelNode; isRoot: boolean; onOpen(el: HTMLElement): void }) {
  const tone = focus.lane === "side" ? "border-side" : focus.lane === "experiment" ? "border-experiment" : "border-intent";
  return (
    <button
      type="button"
      onClick={(e) => onOpen(e.currentTarget)}
      disabled={!focus.itemId}
      className={`absolute w-[150px] rounded-[12px] border-[1.5px] bg-surface px-3 py-2 text-left shadow-[var(--shadow-goal)] disabled:cursor-default ${tone}`}
      style={{ left: 0, top: -31 }}
    >
      <span className="flex items-center gap-1 text-meta font-medium text-intent">
        <Compass size={11} strokeWidth={2} aria-hidden="true" />
        {isRoot ? t("intentNode.projectGoal") : focus.tag ? t("roadmapNodes.currentLevel", { value1: focus.tag }) : t("roadmapNodes.untaggedLevel")}
      </span>
      <span className="mt-0.5 line-clamp-2 block text-body leading-[1.35] font-semibold">{focus.title}</span>
    </button>
  );
}

export function Vertebra({ v, transition, appear, highlighted, onPress }: { v: LVertebra; transition: object; appear: number | null; highlighted: boolean; onPress(el: HTMLElement): void }) {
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
    <Tip content={`${node.title} · ${describeNode(node)}${deep ? t("roadmapNodes.drillHint") : ""}`}>
    <motion.button
      type="button"
      initial={appear === null ? false : { opacity: 0, scale: 0.4, x: v.x - size / 2, y: v.y - size / 2 }}
      animate={{ opacity: 1, scale: 1, x: v.x - size / 2, y: v.y - size / 2 }}
      exit={appear === null ? undefined : { opacity: 0, scale: 0.4, transition: { duration: 0.15 } }}
      transition={{ ...transition, opacity: { duration: 0.3, delay: appear ?? 0 }, scale: { type: "spring", stiffness: 260, damping: 18, delay: appear ?? 0 } }}
      onClick={(e) => onPress(e.currentTarget)}
      data-node={node.id}
      data-state={node.state}
      aria-label={`${node.title}${t("common.separator")}${describeNode(node)}${deep ? t("roadmapNodes.subtaskHint") : ""}`}
      aria-hidden={v.self || undefined}
      tabIndex={v.self ? -1 : undefined}
      className="group absolute top-0 left-0"
      style={{ width: size, height: size }}
    >
      <Bone node={node} size={size} highlighted={highlighted} />
      {label && (
        <span
          className={`absolute truncate rounded-[4px] bg-canvas/85 px-0.5 leading-[1.3] whitespace-nowrap ${label.muted ? "text-ink-2" : "font-medium text-ink"} group-hover:text-ink`}
          style={{ ...place, maxWidth: `calc(${label.width}px * var(--label-scale, 1))`, fontSize: "calc(var(--text-label) * var(--label-scale, 1))" }}
        >
          {label.text}
          {deep && <span className="ml-0.5 text-intent">›</span>}
        </span>
      )}
    </motion.button>
    </Tip>
  );
}

/** A vertebra: a rounded bone, not a dot. Who holds it rides on it in their colour. The legend draws the same thing. */
export function Bone({ node, size, highlighted }: { node: KeelNode; size: number; highlighted: boolean }) {
  const ring = highlighted ? "outline-2 outline-offset-2 outline-intent" : "";
  const base = `relative grid shrink-0 place-items-center rounded-full ${ring}`;
  const style = { width: size, height: size };
  if (node.state === "done")
    return (
      <span className={`${base} border-[1.5px] border-write/55 bg-progress-complete text-write`} style={style}>
        <Check size={size * 0.55} strokeWidth={2.6} aria-hidden="true" />
      </span>
    );
  if (node.state === "abandoned")
    return (
      <span className={`${base} border-[1.5px] border-line-strong bg-surface-muted text-ink-3`} style={style}>
        <X size={size * 0.55} strokeWidth={2.4} aria-hidden="true" />
      </span>
    );
  // Submitted, waiting for your eyes: amber, never the green tick until approved.
  if (node.state === "review")
    return (
      <span className={`${base} border-2 border-attention bg-attention-soft text-attention`} style={style}>
        <Eye size={size * 0.55} strokeWidth={2.4} aria-hidden="true" />
      </span>
    );
  if ((node.state === "running" || node.state === "claimed") && node.owner) {
    const color = agentColor(node.owner);
    return (
      <span
        className={`${base} border-2 font-bold text-white ${node.ownerLabel ? "border-dashed border-side" : "border-surface"}`}
        style={{
          ...style,
          fontSize: size >= 18 ? "var(--text-meta)" : 0,
          background: color,
          boxShadow: `0 0 0 1px var(--color-line)${node.state === "running" ? `, 0 0 0 3px color-mix(in srgb, ${color} 25%, transparent)` : ""}`,
        }}
      >
        {size >= 18 ? (node.ownerLabel ?? initialsOf(node.owner)) : null}
        {node.state === "running" && (
          <span aria-hidden="true" className="keel-breathe absolute -inset-[5px] rounded-full border-2" style={{ borderColor: `color-mix(in srgb, ${color} 35%, transparent)`, animationDelay: phaseFromId(node.id, BREATHE_PERIOD) }} />
        )}
      </span>
    );
  }
  const todo =
    node.lane === "experiment"
      ? "border-[1.5px] border-dashed border-experiment bg-surface-muted"
      : node.lane === "side"
        ? "border-[1.5px] border-dashed border-side bg-surface"
        : "border-[1.5px] border-dashed border-ink-3/70 bg-surface";
  return <span className={`${base} ${todo}`} style={style} />;
}
