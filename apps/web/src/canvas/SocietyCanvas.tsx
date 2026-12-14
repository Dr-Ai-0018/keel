import { t, useLanguage } from "../lib/i18n";
import { ZONE_META } from "../lib/labels";
import { briefingText } from "../lib/autonomy";
import { readItemLinks, type BoardItem, type SecretaryBriefing } from "@keel/shared";
import {
  Background,
  BackgroundVariant,
  Controls,
  MarkerType,
  MiniMap,
  ReactFlow,
  useNodesState,
  useReactFlow,
  type Edge,
  type EdgeTypes,
  type FitViewOptions,
  type Node,
  type NodeTypes,
  type Viewport,
} from "@xyflow/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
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

const MIN_INITIAL_ZOOM = 0.8;
const MINIMAP_STYLE = { width: 168, height: 112, margin: 16 };

export interface CanvasApi {
  flyTo(itemId: string, opts?: { zoom?: number; offsetY?: number }): void;
  overview(): void;
  resetLayout(): void;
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
  const [selected, setSelected] = useState<string | null>(null);
  const focusId = hovered ?? selected;
  const [manual, setManual] = useState<Positions>(() => loadManualPositions());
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
    () => computeLayout(itemList, manual, { rank: (item) => ranks.get(item.id) ?? STAGE_RANK.unclaimed, foldDone: !doneOpen }),
    [itemList, manual, ranks, doneOpen],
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
          } as ItemFlowNode;
        });
      return [...territoryNodes, restNode, ...(stackNode ? [stackNode] : []), ...itemNodes];
    });
  }, [itemList, layout, territoryNodes, restNode, stackNode, setNodes]);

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
  /** Zoomed far out, the words that matter (status, why it is stuck) are scaled back up to stay readable. */
  const keyScale = useCallback((zoom: number) => {
    paneRef.current?.style.setProperty("--key-scale", String(Math.min(2.5, Math.max(1, 1 / zoom))));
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
    const floating = [ui.secretaryAnchor.current?.closest("aside"), pane.querySelector("[data-member-bar]")];
    for (const el of floating) {
      const d = el?.getBoundingClientRect();
      if (!d?.width) continue;
      const onRight = d.left + d.width / 2 > p.left + p.width / 2;
      const onBottom = d.top + d.height / 2 > p.top + p.height / 2;
      const column = (onRight ? p.right - d.left : d.right - p.left) + 16;
      const band = (onBottom ? p.bottom - d.top : d.bottom - p.top) + 16;
      if ((p.width - column) * p.height >= p.width * (p.height - band)) {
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

  const fitted = useRef(false);
  useEffect(() => {
    const pane = paneRef.current;
    if (fitted.current || !pane || !flow.viewportInitialized) return;
    const cards = nodes.filter(isCard);
    if (!cards.length || cards.some((node) => !node.measured?.width || !node.measured.height)) return;
    const goal = cards.find((node) => node.type === "intent");
    const focus = cards.filter((node) => node === goal || node.data.item.zone === "tasks");
    // The rest area sits beside the goal: framed with it, so idle members are in the first view.
    const rest = nodes.find((node) => node.type === "rest");
    const bounds = flow.getNodesBounds([...(focus.length ? focus : cards), ...(rest ? [rest] : [])]);
    const frame = requestAnimationFrame(() => {
      const { clientWidth: width, clientHeight: height } = pane;
      const edge = 40;
      // Keep clear of the assistant and the member bar, not just the window edge.
      const room = insets();
      const left = Math.max(edge, room.left);
      const right = Math.max(edge, room.right);
      const top = Math.max(edge, room.top);
      const bottom = Math.max(edge, room.bottom);
      const fitZoom = Math.min((width - left - right) / bounds.width, (height - top - bottom) / bounds.height);
      const zoom = Math.max(MIN_INITIAL_ZOOM, Math.min(0.9, fitZoom));
      let x = left + (width - left - right) / 2 - (bounds.x + bounds.width / 2) * zoom;
      let y = top + (height - top - bottom) / 2 - (bounds.y + bounds.height / 2) * zoom;
      if (goal) {
        // Keep the goal and the rest area beside it whole; on a narrow screen only the goal fits.
        const both = rest ? flow.getNodesBounds([goal, rest]) : null;
        const rect = both && both.width * zoom <= width - left - right ? both : flow.getNodesBounds([goal]);
        const rectRight = (rect.x + rect.width) * zoom;
        x = Math.max(left - rect.x * zoom, Math.min(x, width - right - rectRight));
        const aboveMap = !narrow && x + rectRight > width - MINIMAP_STYLE.width - edge;
        const floor = height - Math.max(bottom, aboveMap ? MINIMAP_STYLE.height + 2 * MINIMAP_STYLE.margin + edge : 0);
        y = Math.max(top - rect.y * zoom, Math.min(y, floor - (rect.y + rect.height) * zoom));
      }
      fitted.current = true;
      keyScale(zoom);
      void flow.setViewport({ x, y, zoom });
    });
    return () => cancelAnimationFrame(frame);
  }, [nodes, flow, insets, narrow, keyScale]);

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
    () => ({ level, attention, needs: needs.byItem, blockedReasons, progress, agentsById, running, items, latestRuns, queues }),
    [level, attention, needs.byItem, blockedReasons, progress, agentsById, running, items, latestRuns, queues, language],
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
        const zoom = opts?.zoom ?? Math.max(flow.getZoom(), 1);
        void flow.setCenter(rect.x + rect.w / 2, rect.y + rect.h / 2 + (opts?.offsetY ?? 0), { zoom, duration: duration() });
      },
      overview() {
        void flow.fitView({ ...framing(), duration: duration() });
      },
      resetLayout() {
        saveManualPositions({});
        setManual({});
      },
      rectOf,
    });
    return () => onReady(null);
  }, [flow, onReady, rectOf, framing]);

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
          onNodeDragStop={onNodeDragStop}
          onNodeMouseEnter={(_, node) => isCard(node) && setHovered(node.id)}
          onNodeMouseLeave={() => setHovered(null)}
          onSelectionChange={({ nodes: picked }) => setSelected(picked[0]?.id ?? null)}
          onNodeClick={(event, node) => {
            // Buttons on a card (its decision, the goal's counts) do their own thing.
            const target = event.target as HTMLElement;
            if (!isCard(node) || target.closest("button, a, input, select, textarea")) return;
            onOpenItem(node.id, event.currentTarget as HTMLElement);
          }}
          className="keel-ground"
          minZoom={0.2}
          maxZoom={2}
          nodesConnectable={false}
          nodesFocusable
          zoomOnDoubleClick={false}
          elevateNodesOnSelect={false}
          aria-label={t("societyCanvas.projectCanvas")}
          ariaLabelConfig={ariaLabels}
        >
          <Background variant={BackgroundVariant.Dots} gap={22} size={1.2} color="var(--color-canvas-dot)" />
          <Controls position="top-left" showInteractive={false} showFitView={false} aria-label={t("societyCanvas.canvasControls")}>

          </Controls>
          {/* On a phone the map would cover a third of the ground; zoom and pan do its job. */}
          {!narrow && <MiniMap
            position="bottom-right"
            pannable
            zoomable
            ariaLabel={t("societyCanvas.minimap")}
            nodeColor={(node) => (node.type === "territory" || node.type === "rest" || node.type === "doneStack" ? "transparent" : node.type === "intent" ? "var(--color-side)" : node.type === "divergence" ? "var(--color-attention-line)" : "var(--color-bone-shade)")}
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
