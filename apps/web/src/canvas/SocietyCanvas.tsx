import { t, useLanguage } from "../lib/i18n";
import { ZONE_META } from "../lib/labels";
import { briefingText } from "../lib/autonomy";
import { readItemLinks, type BoardItem, type SecretaryBriefing } from "@keel/shared";
import {
  Background,
  BackgroundVariant,
  ControlButton,
  Controls,
  MarkerType,
  MiniMap,
  ReactFlow,
  useNodesState,
  useReactFlow,
  useViewport,
  type Edge,
  type EdgeTypes,
  type FitViewOptions,
  type Node,
  type NodeTypes,
  type Viewport,
} from "@xyflow/react";
import { LocateFixed, Minus, Plus } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Tip } from "../app/Tip";
import { prefersReducedMotion, useNarrow, useUi } from "../app/ui";
import { useLatestRuns, useQueueLengths } from "../loop/hooks";
import { useNeedsYou } from "../loop/needs-you";
import { useTaskStages } from "../loop/stages";
import { useSociety } from "../store/society";
import { RelationEdge, type RelationEdgeType, type RelationKind } from "./edges/RelationEdge";
import { AgentLayer } from "./layers/AgentLayer";
import { cardOf, type Activity } from "./layers/activity";
import { MemberBar } from "./layers/MemberBar";
import { PulseLayer, type PulseResolver } from "./layers/PulseLayer";
import { computeSpots, membersOf } from "./layers/spots";
import {
  DONE_STACK_ID,
  OVERVIEW_GOAL_EXTRA,
  NODE_H,
  NODE_W,
  TERRITORIES,
  TERRITORY_PAD,
  computeLayout,
  isDoneTask,
  loadManualPositions,
  restArea,
  nodeSize,
  saveManualPositions,
  type Positions,
} from "./layout";
import { DivergenceNode } from "./nodes/DivergenceNode";
import { IntentNode } from "./nodes/IntentNode";
import { ItemNode } from "./nodes/ItemNode";
import type { Side } from "./nodes/parts";
import { DoneStackNode, type DoneStackNodeType } from "./nodes/DoneStackNode";
import { RestNode, type RestNodeType } from "./nodes/RestNode";
import { STAGE_RANK, isBlocked } from "./rank";
import { TerritoryNode, type TerritoryNodeType } from "./nodes/TerritoryNode";
import { SceneContext, zoomLevelOf, type NodeData, type TaskProgress, type ZoomLevel } from "./scene";

const nodeTypes: NodeTypes = {
  item: ItemNode,
  intent: IntentNode,
  divergence: DivergenceNode,
  territory: TerritoryNode,
  rest: RestNode,
  doneStack: DoneStackNode,
} as NodeTypes;
const edgeTypes: EdgeTypes = { relation: RelationEdge } as EdgeTypes;

type ItemFlowNode = Node<NodeData, "item" | "intent" | "divergence">;
type AnyFlowNode = ItemFlowNode | TerritoryNodeType | RestNodeType | DoneStackNodeType;

/** A board item's card, as opposed to the ground under it or the done pile. */
function isCard(node: AnyFlowNode): node is ItemFlowNode {
  return node.type === "item" || node.type === "intent" || node.type === "divergence";
}

/** Zoom range of the first view: below the floor card text gets too small to read. */
const HOME_ZOOM = { wide: [0.6, 1], narrow: [0.45, 0.9] } as const;
/** "Fit canvas" shows everything, but not smaller than this. */
const MIN_FIT_ZOOM = 0.35;
const MINIMAP_STYLE = { width: 168, height: 112, margin: 16 };

const CANVAS_MIN_ZOOM = 0.2;
const CANVAS_MAX_ZOOM = 2;

export interface CanvasApi {
  flyTo(itemId: string, opts?: { zoom?: number; offsetY?: number }): void;
  overview(): void;
  /** Back to the first view: the goal and what needs attention. */
  home(): void;
  resetLayout(): void;
  /** Whether any card was moved by hand, i.e. whether resetting the layout would change anything. */
  hasManualLayout(): boolean;
  /** Current flow-space rectangle of an item, measured when available. */
  rectOf(itemId: string): { x: number; y: number; w: number; h: number } | null;
}

function nodeTypeOf(item: BoardItem): ItemFlowNode["type"] {
  if (item.zone === "intent" && item.status === "active") return "intent";
  if (item.zone === "divergences") return "divergence";
  return "item";
}

function facingSides(a: { x: number; y: number; w: number; h: number }, b: { x: number; y: number; w: number; h: number }): [Side, Side] {
  const dx = b.x + b.w / 2 - (a.x + a.w / 2);
  const dy = b.y + b.h / 2 - (a.y + a.h / 2);
  if (Math.abs(dx) > Math.abs(dy) * 0.75) return dx > 0 ? ["right", "left"] : ["left", "right"];
  return dy > 0 ? ["bottom", "top"] : ["top", "bottom"];
}

export function SocietyCanvas({
  onReady,
  onOpenItem,
  children,
}: {
  onReady: (api: CanvasApi | null) => void;
  onOpenItem: (itemId: string, returnFocus?: HTMLElement | null) => void;
  children?: React.ReactNode;
}) {
  const items = useSociety((s) => s.items);
  const agents = useSociety((s) => s.agents);
  const briefings = useSociety((s) => s.briefings);
  const running = useSociety((s) => s.running);
  const language = useLanguage();
  const narrow = useNarrow();
  const flow = useReactFlow();

  const [hovered, setHovered] = useState<string | null>(null);
  // The card whose details are open is the selected one; closing the details clears it.
  const { openedItem } = useUi();
  const focusId = hovered ?? openedItem;
  const [manual, setManual] = useState<Positions>(() => loadManualPositions());
  const manualRef = useRef(manual);
  manualRef.current = manual;
  const [level, setLevel] = useState<ZoomLevel>("overview");
  const [nodes, setNodes, onNodesChange] = useNodesState<AnyFlowNode>([]);
  const nodesRef = useRef(nodes);
  nodesRef.current = nodes;

  const itemList = useMemo(() => [...items.values()], [items]);
  const latestRuns = useLatestRuns();
  const needs = useNeedsYou();
  const [doneOpen, setDoneOpen] = useState(false);
  const stages = useTaskStages();
  const ranks = useMemo(() => new Map([...stages.byItem].map(([id, stage]) => [id, STAGE_RANK[stage]])), [stages]);
  const layout = useMemo(
    () => computeLayout(itemList, manual, {
        rank: (item) => ranks.get(item.id) ?? STAGE_RANK.unclaimed,
        foldDone: !doneOpen,
        // Zoomed far out the goal card is taller (its progress line is scaled up): leave room below it.
        goalExtra: level === "overview" ? OVERVIEW_GOAL_EXTRA : 0,
      }),
    [itemList, manual, ranks, doneOpen, level],
  );
  const doneCount = useMemo(() => itemList.filter(isDoneTask).length, [itemList]);

  // Territories stretch to cover whatever has been placed in them.
  const territoryNodes = useMemo<TerritoryNodeType[]>(() => {
    const stack = layout[DONE_STACK_ID];
    return TERRITORIES.map((t) => {
      let { x, y, w, h } = t;
      let count = 0;
      const placed = itemList
        .filter((item) => item.zone === t.zone && layout[item.id] && !manual[item.id])
        .map((item) => ({ p: layout[item.id]!, size: nodeSize(item) }));
      if (t.zone === "tasks" && stack) placed.push({ p: stack, size: { w: NODE_W, h: NODE_H } });
      // Folded done tasks still count towards the area's total.
      if (t.zone === "tasks" && !doneOpen) count += doneCount;
      for (const { p, size } of placed) {
        if (p !== stack) count += 1;
        const right = Math.max(x + w, p.x + size.w + TERRITORY_PAD.side);
        const bottom = Math.max(y + h, p.y + size.h + TERRITORY_PAD.bottom);
        x = Math.min(x, p.x - TERRITORY_PAD.side);
        y = Math.min(y, p.y - TERRITORY_PAD.top);
        w = right - x;
        h = bottom - y;
      }
      return {
        id: `territory:${t.zone}`,
        type: "territory" as const,
        position: { x, y },
        data: { zone: t.zone, label: ZONE_META[t.zone].label, w, h, count },
        draggable: false,
        selectable: false,
        focusable: false,
        zIndex: -1,
      };
    });
  }, [itemList, layout, manual, doneOpen, doneCount, language]);

  const toggleDone = useCallback(() => setDoneOpen((v) => !v), []);
  const stackNode = useMemo<DoneStackNodeType | null>(() => {
    const at = layout[DONE_STACK_ID];
    if (!at) return null;
    return {
      id: DONE_STACK_ID,
      type: "doneStack",
      position: at,
      data: { count: doneCount, open: doneOpen, onToggle: toggleDone },
      draggable: false,
      selectable: false,
      focusable: false,
      zIndex: 1,
    };
  }, [layout, doneCount, doneOpen, toggleDone, language]);

  const memberCount = useMemo(() => agents.filter((agent) => agent.role !== "secretary" && !agent.retired).length, [agents]);
  const restNode = useMemo<RestNodeType>(() => {
    const area = restArea(memberCount);
    return {
      id: "rest-area",
      type: "rest",
      position: { x: area.x, y: area.y },
      data: { w: area.w, h: area.h },
      draggable: false,
      selectable: false,
      focusable: false,
      zIndex: -1,
    };
  }, [memberCount]);

  // Sync store → flow nodes, preserving measured sizes, selection and in-flight drags.
  useEffect(() => {
    setNodes((previous) => {
      const prevById = new Map(previous.map((node) => [node.id, node]));
      const itemNodes: ItemFlowNode[] = itemList
        .filter((item) => layout[item.id])
        .map((item) => {
          const prev = prevById.get(item.id) as ItemFlowNode | undefined;
          return {
            ...(prev ?? {}),
            id: item.id,
            type: nodeTypeOf(item),
            position: prev?.dragging ? prev.position : layout[item.id]!,
            data: { item },
            ariaLabel: t("societyCanvas.pressEnterForDetails", { value1: item.title }),
            zIndex: item.zone === "intent" ? 2 : 1,
            selected: item.id === openedItem,
          } as ItemFlowNode;
        });
      return [...territoryNodes, restNode, ...(stackNode ? [stackNode] : []), ...itemNodes];
    });
  }, [itemList, layout, territoryNodes, restNode, stackNode, setNodes, openedItem]);

  const rectOf = useCallback((id: string) => {
    const node = nodesRef.current.find((candidate) => candidate.id === id);
    if (!node) return null;
    const item = items.get(id);
    const fallback = item ? nodeSize(item) : { w: 236, h: 112 };
    return {
      x: node.position.x,
      y: node.position.y,
      w: node.measured?.width ?? fallback.w,
      h: node.measured?.height ?? fallback.h,
    };
  }, [items]);

  const edges = useMemo<RelationEdgeType[]>(() => {
    const result = new Map<string, RelationEdgeType>();
    const activeIntent = itemList.find((item) => item.zone === "intent" && item.status === "active");
    const stackAt = layout[DONE_STACK_ID];
    // A finished card folded into the pile draws its lines from the pile.
    const shownAs = (id: string) => (layout[id] ? id : stackAt && items.get(id) && isDoneTask(items.get(id)!) ? DONE_STACK_ID : null);
    const rectFor = (id: string) =>
      rectOf(id) ??
      (id === DONE_STACK_ID && stackAt ? { ...stackAt, w: NODE_W, h: NODE_H } : layout[id] && items.get(id) ? { ...layout[id]!, ...nodeSize(items.get(id)!) } : null);
    const add = (fromId: string, toId: string, relation: RelationKind, tier: "primary" | "secondary") => {
      const source = shownAs(fromId);
      const target = shownAs(toId);
      if (!source || !target || source === target) return;
      const id = `${relation}:${source}->${target}`;
      // Several lines between the pile and one card become one line with a count.
      const same = result.get(id);
      if (same) {
        same.data = { ...same.data!, count: (same.data!.count ?? 1) + 1 };
        return;
      }
      const a = rectFor(source);
      const b = rectFor(target);
      if (!a || !b) return;
      const [from, to] = facingSides(a, b);
      result.set(id, {
        id,
        source,
        target,
        sourceHandle: `s-${from}`,
        targetHandle: `t-${to}`,
        type: "relation",
        data: { relation, tier, emphasis: focusId ? (source === focusId || target === focusId ? "focus" : "dim") : "rest" },
        markerEnd: {
          type: MarkerType.ArrowClosed,
          width: 14,
          height: 14,
          color: relation === "contests" ? "var(--color-attention-line)" : relation === "supersedes" ? "var(--color-ink-3)" : "var(--color-bone-shade)",
        },
        selectable: false,
        focusable: false,
      });
    };
    for (const item of itemList) {
      const parents = readItemLinks(item).derivedFrom ?? [];
      for (const parent of parents) {
        if (!items.has(parent)) continue;
        const fromIntent = items.get(parent)!.zone === "intent";
        add(parent, item.id, "derives", fromIntent || item.zone === "divergences" ? "primary" : "secondary");
      }
      if (item.supersededBy && items.has(item.supersededBy)) add(item.id, item.supersededBy, "supersedes", "primary");
      if (item.zone === "divergences" && parents.length === 0 && activeIntent) {
        add(activeIntent.id, item.id, item.status === "active" ? "contests" : "derives", "primary");
      }
    }
    return [...result.values()];
    // node measurements change sides only marginally; recompute with layout & items
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [itemList, items, layout, nodes.length, focusId]);

  const ui = useUi();
  const paneRef = useRef<HTMLDivElement>(null);
  /**
   * Zoomed far out, the words that matter (status, why it is stuck, titles) are scaled back up,
   * only as far as it takes to stay readable: about 10px on screen and no bigger, so a card
   * a little zoomed out still looks like a card, and only the far view gets much help.
   */
  const keyScale = useCallback((zoom: number) => {
    const upTo = (px: number, natural: number, max: number) => String(Math.min(max, Math.max(1, px / (natural * zoom))));
    paneRef.current?.style.setProperty("--key-scale", upTo(10, 11, 2.5));
    paneRef.current?.style.setProperty("--title-scale", upTo(10.5, 15, 2));
  }, []);
  /**
   * The room taken by what floats over the ground: the assistant in the top-right corner
   * and the member bar in the bottom-left. Each gives up whichever strip costs less
   * ground, a column on wide screens or a band on tall ones.
   */
  const insets = useCallback(() => {
    const out = { top: 0, right: 0, bottom: 0, left: 0 };
    const pane = paneRef.current;
    if (!pane) return out;
    const p = pane.getBoundingClientRect();
    const floating = [
      ui.secretaryAnchor.current?.closest("aside"),
      pane.querySelector("[data-member-bar]"),
      pane.querySelector(".react-flow__controls"),
      pane.querySelector(".react-flow__minimap"),
    ];
    for (const el of floating) {
      const d = el?.getBoundingClientRect();
      if (!d?.width) continue;
      const onRight = d.left + d.width / 2 > p.left + p.width / 2;
      const onBottom = d.top + d.height / 2 > p.top + p.height / 2;
      const column = (onRight ? p.right - d.left : d.right - p.left) + 16;
      const band = (onBottom ? p.bottom - d.top : d.bottom - p.top) + 16;
      // On a phone width is what runs short: give up height only.
      const preferBand = p.height > p.width * 1.3;
      if (!preferBand && (p.width - column) * p.height >= p.width * (p.height - band)) {
        const side = onRight ? "right" : "left";
        out[side] = Math.max(out[side], column);
      } else {
        const side = onBottom ? "bottom" : "top";
        out[side] = Math.max(out[side], band);
      }
    }
    return out;
  }, [ui]);

  const framing = useCallback((): FitViewOptions => {
    const edge = 28;
    const room = insets();
    const px = (side: keyof typeof room) => `${Math.round(Math.max(edge, room[side]))}px` as const;
    return { padding: { top: px("top"), bottom: px("bottom"), left: px("left"), right: px("right") }, maxZoom: 0.9 };
  }, [insets]);

  /**
   * The first view: the goal whole, then what is stuck or waiting on you, the idle members,
   * work under way, unclaimed work, open divergences. Zoom never drops below a readable
   * floor; whatever does not fit at that floor is left for panning, last in the list first.
   */
  const homeViewport = useCallback((): Viewport | null => {
    const pane = paneRef.current;
    if (!pane || !pane.clientWidth || !pane.clientHeight) return null;
    const all = nodesRef.current;
    const cards = all.filter(isCard);
    if (!cards.length) return null;
    const box = (node: AnyFlowNode) => {
      const size = isCard(node) ? nodeSize(node.data.item) : { w: 0, h: 0 };
      return { x: node.position.x, y: node.position.y, w: node.measured?.width ?? size.w, h: node.measured?.height ?? size.h };
    };
    const goal = cards.find((node) => node.type === "intent");
    const tier = (node: ItemFlowNode): number => {
      const { item } = node.data;
      if (item.zone === "divergences") return item.status === "active" ? 5 : -1;
      if (item.zone !== "tasks") return -1;
      const stage = stages.byItem.get(item.id);
      return stage === "needsYou" ? 1 : stage === "underway" ? 3 : stage === "unclaimed" ? 4 : -1;
    };
    const near = (r: { x: number; y: number; w: number; h: number }) => Math.hypot(r.x + r.w / 2, r.y + r.h / 2);
    const wanted: Array<{ tier: number; rect: ReturnType<typeof box> }> = [];
    for (const node of cards) if (node !== goal && tier(node) > 0) wanted.push({ tier: tier(node), rect: box(node) });
    // On a phone the member bar already shows everyone; the idle area would only pull the
    // view sideways and cut a column of cards in half.
    const rest = narrow ? undefined : (all.find((node) => node.type === "rest") as RestNodeType | undefined);
    if (rest) wanted.push({ tier: 2, rect: { ...rest.position, w: rest.data.w, h: rest.data.h } });
    wanted.sort((a, b) => a.tier - b.tier || near(a.rect) - near(b.rect));
    // Without a goal, frame the cards nearest the middle instead.
    const first = goal ? box(goal) : wanted.shift()?.rect ?? box(cards[0]!);

    const width = pane.clientWidth;
    const height = pane.clientHeight;
    const edge = narrow ? 16 : 32;
    // On a phone the side margin is smaller than the gap between two columns of cards,
    // so the next column is fully off screen rather than showing a sliver.
    const side = narrow ? 8 : edge;
    // Keep clear of the assistant, the member bar, the zoom buttons and the map.
    const room = insets();
    const left = Math.max(side, room.left);
    const right = Math.max(side, room.right);
    // A little more at the top, so the area titles above the first row clear the top bar.
    const top = Math.max(edge, room.top) + (narrow ? 0 : 16);
    const bottom = Math.max(edge, room.bottom);
    const roomW = Math.max(1, width - left - right);
    const roomH = Math.max(1, height - top - bottom);
    const [minZoom, maxZoom] = narrow ? HOME_ZOOM.narrow : HOME_ZOOM.wide;

    let frame = { x0: first.x, y0: first.y, x1: first.x + first.w, y1: first.y + first.h };
    for (const { rect } of wanted) {
      const next = {
        x0: Math.min(frame.x0, rect.x),
        y0: Math.min(frame.y0, rect.y),
        x1: Math.max(frame.x1, rect.x + rect.w),
        y1: Math.max(frame.y1, rect.y + rect.h),
      };
      if ((next.x1 - next.x0) * minZoom <= roomW && (next.y1 - next.y0) * minZoom <= roomH) frame = next;
    }
    const frameW = frame.x1 - frame.x0;
    const frameH = frame.y1 - frame.y0;
    const zoom = Math.max(minZoom, Math.min(maxZoom, roomW / frameW, roomH / frameH));
    // Centred in the free room; if even the goal alone is too big, its top-left corner stays in view.
    let x = frameW * zoom <= roomW ? left + (roomW - frameW * zoom) / 2 - frame.x0 * zoom : left - frame.x0 * zoom;
    if (frameW * zoom < roomW - 1) {
      // Room to spare across: slide within it so no card is left cut in half at a side.
      const boxes = cards.map(box);
      const cut = (at: number) =>
        boxes.filter((b) => {
          const l = at + b.x * zoom;
          const r = at + (b.x + b.w) * zoom;
          return (l < 0 && r > 0) || (l < width && r > width);
        }).length;
      const options = [x, left - frame.x0 * zoom, width - right - frame.x1 * zoom];
      x = options.reduce((best, at) => (cut(at) < cut(best) ? at : best), x);
    }
    const y = frameH * zoom <= roomH ? top + (roomH - frameH * zoom) / 2 - frame.y0 * zoom : top - frame.y0 * zoom;
    return { x, y, zoom };
  }, [insets, narrow, stages]);

  /** Set once the person pans or zooms; until then the view follows the window. */
  const moved = useRef(false);
  const settle = useRef(0);
  const homeFrame = useCallback(
    (animate: boolean) => {
      const viewport = homeViewport();
      if (!viewport) return;
      moved.current = false;
      keyScale(viewport.zoom);
      const duration = animate && !prefersReducedMotion() ? 650 : 0;
      void flow.setViewport(viewport, { duration });
      // Zoomed far out, cards are measured with their enlarged words and frame too small.
      // Once they are measured at the new zoom, frame again so the view is the same every time.
      window.clearTimeout(settle.current);
      const check = (left: number, wait: number) => {
        settle.current = window.setTimeout(() => {
          const again = homeViewport();
          if (!again || moved.current) return;
          const now = flow.getViewport();
          if (Math.abs(again.zoom - now.zoom) < 0.005 && Math.abs(again.x - now.x) < 2 && Math.abs(again.y - now.y) < 2) return;
          keyScale(again.zoom);
          void flow.setViewport(again, { duration: duration ? 200 : 0 });
          if (left > 1) check(left - 1, (duration ? 200 : 0) + 150);
        }, wait);
      };
      check(3, duration + 150);
    },
    [homeViewport, flow, keyScale],
  );
  useEffect(() => () => window.clearTimeout(settle.current), []);

  const fitted = useRef(false);
  useEffect(() => {
    if (fitted.current || !paneRef.current || !flow.viewportInitialized) return;
    const cards = nodes.filter(isCard);
    if (!cards.length || cards.some((node) => !node.measured?.width || !node.measured.height)) return;
    const frame = requestAnimationFrame(() => {
      fitted.current = true;
      homeFrame(false);
    });
    return () => cancelAnimationFrame(frame);
  }, [nodes, flow, homeFrame]);

  // The window itself changed size (a wide screen turned narrow): frame again, unless the
  // person has already moved the view. The canvas growing or shrinking inside the page (the
  // activity log opening, a panel) leaves the view alone, so no card moves under the pointer.
  const homeFrameRef = useRef(homeFrame);
  homeFrameRef.current = homeFrame;
  useEffect(() => {
    const pane = paneRef.current;
    if (!pane) return;
    let frame = 0;
    let lastWindow = { w: window.innerWidth, h: window.innerHeight };
    let lastPane = { w: pane.clientWidth, h: pane.clientHeight };
    // After the window changes, the page takes a moment to settle into its narrow or wide
    // layout; the canvas resizing during that moment still counts as the window's doing.
    let windowChangedAt = -Infinity;
    const reframe = () => {
      if (!fitted.current || moved.current) return;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => requestAnimationFrame(() => homeFrameRef.current(false)));
    };
    const onWindow = () => {
      const now = { w: window.innerWidth, h: window.innerHeight };
      if (now.w === lastWindow.w && now.h === lastWindow.h) return;
      lastWindow = now;
      windowChangedAt = performance.now();
      reframe();
    };
    const observer = new ResizeObserver(() => {
      const now = { w: pane.clientWidth, h: pane.clientHeight };
      if (now.w === lastPane.w && now.h === lastPane.h) return;
      lastPane = now;
      if (performance.now() - windowChangedAt < 600) reframe();
    });
    window.addEventListener("resize", onWindow);
    observer.observe(pane);
    return () => {
      window.removeEventListener("resize", onWindow);
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  }, []);

  const members = useMemo(() => membersOf(agents), [agents]);
  const runs = useSociety((s) => s.runs);
  const spots = useMemo(() => computeSpots(members, items, running, rectOf, runs), [members, items, running, rectOf, runs, nodes]);
  /** Where the cards are right now, for members to walk around. */
  const cardRects = useCallback(
    () =>
      nodesRef.current
        .filter(isCard)
        .map((node) => rectOf(node.id))
        .filter((rect): rect is NonNullable<typeof rect> => rect !== null),
    [rectOf],
  );
  const resolver = useRef<PulseResolver>({ rectOf, spotOf: () => null, secretary: () => null });
  resolver.current = {
    rectOf,
    spotOf: (agentId) => spots.get(agentId) ?? null,
    secretary: () => {
      const el = ui.secretaryAnchor.current;
      if (!el) return null;
      const box = el.getBoundingClientRect();
      return flow.screenToFlowPosition({ x: box.left + 22, y: box.top + 22 });
    },
  };

  /** From the member bar: bring the card the member is at into view, or the member itself when idle. */
  const pickMember = useCallback(
    (agentId: string, activity: Activity) => {
      const card = cardOf(activity);
      const rect = card ? rectOf(card) : null;
      const spot = spots.get(agentId);
      const target = rect ? { x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 } : spot;
      if (!target) return;
      moved.current = true;
      void flow.setCenter(target.x, target.y, { zoom: Math.max(flow.getZoom(), 0.9), duration: prefersReducedMotion() ? 0 : 650 });
    },
    [rectOf, spots, flow],
  );

  // The assistant's reports, by card: the headline shown on the card.
  const attention = useMemo(() => {
    const map = new Map<string, SecretaryBriefing>();
    for (const briefing of briefings) if (briefing.status === "open") map.set(briefing.refItemId, briefing);
    return map;
  }, [briefings]);
  const agentsById = useMemo(() => new Map(agents.map((agent) => [agent.id, agent])), [agents]);
  const queues = useQueueLengths();
  const progress = useMemo<TaskProgress>(() => {
    const tasks = itemList.filter((item) => item.zone === "tasks" && (item.status === "active" || item.status === "resolved"));
    // Cards to visit, in the order they sit on the ground.
    const order = (ids: string[]) => ids.sort((a, b) => (ranks.get(a) ?? 0) - (ranks.get(b) ?? 0));
    return {
      done: doneCount,
      total: tasks.length,
      inProgress: stages.underway,
      blocked: order(tasks.filter(isBlocked).map((item) => item.id)),
      waiting: order([...needs.byItem.keys()].filter((id) => items.has(id))),
      needsYou: needs.count,
    };
  }, [itemList, items, ranks, stages, doneCount, needs]);
  // Why each stuck card is stuck: the member's own words, else what the assistant wrote about it.
  const events = useSociety((s) => s.events);
  const blockedReasons = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of itemList) {
      if (!isBlocked(item)) continue;
      const said = [...events].reverse().find((e) => e.kind === "task.blocked" && e.refId === item.id)?.payload.reason;
      const told = attention.get(item.id);
      const reason = typeof said === "string" && said.trim() ? said.trim() : told?.triggerKind === "task.blocked" ? briefingText(told.summary) : "";
      map.set(item.id, reason);
    }
    return map;
  }, [itemList, events, attention]);
  const scene = useMemo(
    () => ({ level, attention, needs: needs.byItem, stages: stages.byItem, blockedReasons, progress, agentsById, running, items, latestRuns, queues }),
    [level, attention, needs.byItem, stages.byItem, blockedReasons, progress, agentsById, running, items, latestRuns, queues, language],
  );

  const onMove = useCallback((_: unknown, viewport: Viewport) => {
    keyScale(viewport.zoom);
    setLevel((current) => {
      const next = zoomLevelOf(viewport.zoom);
      return next === current ? current : next;
    });
  }, [keyScale]);

  const onNodeDragStop = useCallback((_: unknown, _node: AnyFlowNode, dragged: AnyFlowNode[]) => {
    setManual((current) => {
      const next = { ...current };
      for (const node of dragged) if (isCard(node)) next[node.id] = { ...node.position };
      saveManualPositions(next);
      return next;
    });
  }, []);

  useEffect(() => {
    const duration = () => (prefersReducedMotion() ? 0 : 650);
    onReady({
      flyTo(itemId, opts) {
        const rect = rectOf(itemId);
        if (!rect) return;
        moved.current = true;
        const zoom = opts?.zoom ?? Math.max(flow.getZoom(), 1);
        void flow.setCenter(rect.x + rect.w / 2, rect.y + rect.h / 2 + (opts?.offsetY ?? 0), { zoom, duration: duration() });
      },
      overview() {
        moved.current = true;
        void flow.fitView({ ...framing(), minZoom: MIN_FIT_ZOOM, duration: duration() });
      },
      home() {
        homeFrame(true);
      },
      resetLayout() {
        saveManualPositions({});
        setManual({});
      },
      hasManualLayout: () => Object.keys(manualRef.current).length > 0,
      rectOf,
    });
    return () => onReady(null);
  }, [flow, onReady, rectOf, framing, homeFrame]);

  // Every text React Flow reads out, so nothing falls back to its built-in English.
  const ariaLabels = useMemo(() => {
    const direction: Record<string, string> = {
      up: t("societyCanvas.moveUp"),
      down: t("societyCanvas.moveDown"),
      left: t("societyCanvas.moveLeft"),
      right: t("societyCanvas.moveRight"),
    };
    return {
      "node.a11yDescription.default": t("societyCanvas.nodeHelpNoMove"),
      "node.a11yDescription.keyboardDisabled": t("societyCanvas.nodeHelp"),
      "node.a11yDescription.ariaLiveMessage": ({ direction: d, x, y }: { direction: string; x: number; y: number }) =>
        t("societyCanvas.nodeMoved", { value1: direction[d] ?? d, value2: Math.round(x), value3: Math.round(y) }),
      "edge.a11yDescription.default": t("societyCanvas.edgeHelp"),
      "controls.ariaLabel": t("societyCanvas.canvasControls"),
      "controls.zoomIn.ariaLabel": t("societyCanvas.zoomIn"),
      "controls.zoomOut.ariaLabel": t("societyCanvas.zoomOut"),
      "controls.fitView.ariaLabel": t("topBar.fitCanvas"),
      "minimap.ariaLabel": t("societyCanvas.minimap"),
      "handle.ariaLabel": t("societyCanvas.handle"),
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [language]);

  const onKeyDown = useCallback(
    (event: React.KeyboardEvent) => {
      if (event.key !== "Enter") return;
      const target = event.target as HTMLElement;
      const id = target.closest<HTMLElement>(".react-flow__node")?.dataset.id;
      if (id && items.has(id)) onOpenItem(id, target);
    },
    [items, onOpenItem],
  );

  return (
    <SceneContext.Provider value={scene}>
      <div ref={paneRef} className="h-full w-full" data-level={level} onKeyDown={onKeyDown}>
        <ReactFlow<AnyFlowNode, Edge>
          nodes={nodes}
          edges={edges as Edge[]}
          onNodesChange={onNodesChange}
          nodeTypes={nodeTypes}
          edgeTypes={edgeTypes}
          onMove={onMove}
          onMoveStart={(event) => {
            // Only the person's own pan or zoom carries an event; ours do not.
            if (event) moved.current = true;
          }}
          onNodeDragStop={onNodeDragStop}
          onNodeMouseEnter={(_, node) => isCard(node) && setHovered(node.id)}
          onNodeMouseLeave={() => setHovered(null)}
          onNodeClick={(event, node) => {
            // Buttons on a card (its decision, the goal's counts) do their own thing.
            const target = event.target as HTMLElement;
            if (!isCard(node) || target.closest("button, a, input, select, textarea")) return;
            onOpenItem(node.id, event.currentTarget as HTMLElement);
          }}
          className="keel-ground"
          minZoom={CANVAS_MIN_ZOOM}
          maxZoom={CANVAS_MAX_ZOOM}
          nodesConnectable={false}
          nodesFocusable
          zoomOnDoubleClick={false}
          elevateNodesOnSelect={false}
          elementsSelectable={false}
          proOptions={{ hideAttribution: true }}
          aria-label={t("societyCanvas.projectCanvas")}
          ariaLabelConfig={ariaLabels}
        >
          <Background variant={BackgroundVariant.Dots} gap={22} size={1.2} color="var(--color-canvas-dot)" />
          {/* Zoom buttons are drawn here: the built-in ones carry the browser's own hint box. */}
          <Controls position="top-left" showZoom={false} showInteractive={false} showFitView={false} aria-label={t("societyCanvas.canvasControls")}>
            <ZoomButtons />
            <Tip content={t("societyCanvas.backToProgress")} side="right">
              <ControlButton onClick={() => homeFrame(true)} aria-label={t("societyCanvas.backToProgress")}>
                {/* React Flow fills its button icons; this one is drawn in outline. */}
                <LocateFixed size={14} strokeWidth={2} aria-hidden="true" style={{ fill: "none", maxWidth: 14, maxHeight: 14 }} />
              </ControlButton>
            </Tip>
          </Controls>
          {/* On a phone the map would cover a third of the ground; zoom and pan do its job. */}
          {!narrow && <MiniMap
            position="bottom-right"
            pannable
            zoomable
            ariaLabel={t("societyCanvas.minimap")}
            nodeColor={(node) => (node.type === "territory" || node.type === "rest" || node.type === "doneStack" ? "transparent" : node.type === "intent" ? "var(--color-intent)" : "var(--color-bone-shade)")}
            nodeStrokeColor={(node) => (node.type === "territory" ? "var(--color-canvas-dot)" : "transparent")}
            maskColor="color-mix(in srgb, var(--color-canvas) 70%, transparent)"
            style={MINIMAP_STYLE}
          />}
          <AgentLayer members={members} spots={spots} cards={cardRects} />
          <MemberBar members={members} onPick={pickMember} />
          <PulseLayer resolver={resolver} />
          {children}
        </ReactFlow>
      </div>
    </SceneContext.Provider>
  );
}

/** Zoom in and out, greyed out at the limits like the built-in ones, with the page's own hint. */
function ZoomButtons() {
  const flow = useReactFlow();
  const { zoom } = useViewport();
  const atMin = zoom <= CANVAS_MIN_ZOOM;
  const atMax = zoom >= CANVAS_MAX_ZOOM;
  const duration = () => (prefersReducedMotion() ? 0 : 200);
  const icon = { size: 14, strokeWidth: 2, "aria-hidden": true, style: { fill: "none", maxWidth: 14, maxHeight: 14 } } as const;
  return (
    <>
      <Tip content={t("societyCanvas.zoomIn")} side="right">
        <ControlButton className="react-flow__controls-zoomin" disabled={atMax} aria-label={t("societyCanvas.zoomIn")} onClick={() => void flow.zoomIn({ duration: duration() })}>
          <Plus {...icon} />
        </ControlButton>
      </Tip>
      <Tip content={t("societyCanvas.zoomOut")} side="right">
        <ControlButton className="react-flow__controls-zoomout" disabled={atMin} aria-label={t("societyCanvas.zoomOut")} onClick={() => void flow.zoomOut({ duration: duration() })}>
          <Minus {...icon} />
        </ControlButton>
      </Tip>
    </>
  );
}
