import { t, useLanguage } from "../lib/i18n";
import { ZONE_META } from "../lib/labels";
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
import { useSociety } from "../store/society";
import { RelationEdge, type RelationEdgeType, type RelationKind } from "./edges/RelationEdge";
import { AgentLayer } from "./layers/AgentLayer";
import { cardOf, type Activity } from "./layers/activity";
import { MemberBar } from "./layers/MemberBar";
import { PulseLayer, type PulseResolver } from "./layers/PulseLayer";
import { computeSpots, membersOf } from "./layers/spots";
import {
  TERRITORIES,
  TERRITORY_PAD,
  computeLayout,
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
import { RestNode, type RestNodeType } from "./nodes/RestNode";
import { TerritoryNode, type TerritoryNodeType } from "./nodes/TerritoryNode";
import { SceneContext, zoomLevelOf, type NodeData, type ZoomLevel } from "./scene";

const nodeTypes: NodeTypes = {
  item: ItemNode,
  intent: IntentNode,
  divergence: DivergenceNode,
  territory: TerritoryNode,
  rest: RestNode,
} as NodeTypes;
const edgeTypes: EdgeTypes = { relation: RelationEdge } as EdgeTypes;

type ItemFlowNode = Node<NodeData, "item" | "intent" | "divergence">;
type AnyFlowNode = ItemFlowNode | TerritoryNodeType | RestNodeType;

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
  const layout = useMemo(() => computeLayout(itemList, manual), [itemList, manual]);

  // Territories stretch to cover whatever has been placed in them.
  const territoryNodes = useMemo<TerritoryNodeType[]>(() => {
    return TERRITORIES.map((t) => {
      let { x, y, w, h } = t;
      let count = 0;
      for (const item of itemList) {
        if (item.zone !== t.zone || !layout[item.id] || manual[item.id]) continue;
        count += 1;
        const p = layout[item.id]!;
        const size = nodeSize(item);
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
  }, [itemList, layout, manual, language]);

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
      return [...territoryNodes, restNode, ...itemNodes];
    });
  }, [itemList, layout, territoryNodes, restNode, setNodes]);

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
    const result: RelationEdgeType[] = [];
    const activeIntent = itemList.find((item) => item.zone === "intent" && item.status === "active");
    const add = (source: string, target: string, relation: RelationKind, tier: "primary" | "secondary") => {
      const a = rectOf(source) ?? (layout[source] && items.get(source) ? { ...layout[source]!, ...nodeSize(items.get(source)!) } : null);
      const b = rectOf(target) ?? (layout[target] && items.get(target) ? { ...layout[target]!, ...nodeSize(items.get(target)!) } : null);
      if (!a || !b) return;
      const [from, to] = facingSides(a, b);
      result.push({
        id: `${relation}:${source}->${target}`,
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
    return result;
    // node measurements change sides only marginally; recompute with layout & items
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [itemList, items, layout, nodes.length, focusId]);

  const ui = useUi();
  /**
   * Frame the ground around whatever floats over it: the secretary dock owns
   * the top-right corner, so the right edge is padded by its real footprint.
   */
  const framing = useCallback((): FitViewOptions => {
    const edge = 28;
    const dock = ui.secretaryAnchor.current?.closest("aside");
    const pane = dock?.offsetParent;
    let right = edge;
    let top = edge;
    if (dock && pane) {
      const d = dock.getBoundingClientRect();
      const p = pane.getBoundingClientRect();
      const besideIt = p.right - d.left + 16;
      const belowIt = d.bottom - p.top + 16;
      // Give up whichever strip costs less ground: a column on wide screens, a band on tall ones.
      if ((p.width - besideIt) * p.height >= p.width * (p.height - belowIt)) right = besideIt;
      else top = belowIt;
    }
    return {
      padding: { top: `${Math.round(top)}px`, bottom: `${edge}px`, left: `${edge}px`, right: `${Math.round(right)}px` },
      maxZoom: 0.9,
    };
  }, [ui]);

  const paneRef = useRef<HTMLDivElement>(null);
  const fitted = useRef(false);
  useEffect(() => {
    const pane = paneRef.current;
    if (fitted.current || !pane || !flow.viewportInitialized) return;
    const cards = nodes.filter((node): node is ItemFlowNode => node.type !== "territory" && node.type !== "rest");
    if (!cards.length || cards.some((node) => !node.measured?.width || !node.measured.height)) return;
    const goal = cards.find((node) => node.type === "intent");
    const focus = cards.filter((node) => node === goal || node.data.item.zone === "tasks");
    // The rest area sits beside the goal: framed with it, so idle members are in the first view.
    const rest = nodes.find((node) => node.type === "rest");
    const bounds = flow.getNodesBounds([...(focus.length ? focus : cards), ...(rest ? [rest] : [])]);
    const frame = requestAnimationFrame(() => {
      const { clientWidth: width, clientHeight: height } = pane;
      const edge = 40;
      const fitZoom = Math.min((width - 2 * edge) / bounds.width, (height - 2 * edge) / bounds.height);
      const zoom = Math.max(MIN_INITIAL_ZOOM, Math.min(0.9, fitZoom));
      let x = width / 2 - (bounds.x + bounds.width / 2) * zoom;
      let y = height / 2 - (bounds.y + bounds.height / 2) * zoom;
      if (goal) {
        // Keep the goal and the rest area beside it whole; on a narrow screen only the goal fits.
        const both = rest ? flow.getNodesBounds([goal, rest]) : null;
        const rect = both && both.width * zoom <= width - 2 * edge ? both : flow.getNodesBounds([goal]);
        const right = (rect.x + rect.width) * zoom;
        x = Math.max(edge - rect.x * zoom, Math.min(x, width - edge - right));
        const aboveMap = !narrow && x + right > width - MINIMAP_STYLE.width - edge;
        const bottom = height - edge - (aboveMap ? MINIMAP_STYLE.height + 2 * MINIMAP_STYLE.margin : 0);
        y = Math.max(edge - rect.y * zoom, Math.min(y, bottom - (rect.y + rect.height) * zoom));
      }
      fitted.current = true;
      void flow.setViewport({ x, y, zoom });
    });
    return () => cancelAnimationFrame(frame);
  }, [nodes, flow]);

  const members = useMemo(() => membersOf(agents), [agents]);
  const runs = useSociety((s) => s.runs);
  const spots = useMemo(() => computeSpots(members, items, running, rectOf, runs), [members, items, running, rectOf, runs, nodes]);
  /** Where the cards are right now, for members to walk around. */
  const cardRects = useCallback(
    () =>
      nodesRef.current
        .filter((node) => node.type !== "territory" && node.type !== "rest")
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

  const attention = useMemo(() => {
    const map = new Map<string, SecretaryBriefing>();
    for (const briefing of briefings) if (briefing.status === "open") map.set(briefing.refItemId, briefing);
    return map;
  }, [briefings]);
  const agentsById = useMemo(() => new Map(agents.map((agent) => [agent.id, agent])), [agents]);
  const latestRuns = useLatestRuns();
  const queues = useQueueLengths();
  const scene = useMemo(
    () => ({ level, attention, agentsById, running, items, latestRuns, queues }),
    [level, attention, agentsById, running, items, latestRuns, queues, language],
  );

  const onMove = useCallback((_: unknown, viewport: Viewport) => {
    setLevel((current) => {
      const next = zoomLevelOf(viewport.zoom);
      return next === current ? current : next;
    });
  }, []);

  const onNodeDragStop = useCallback((_: unknown, _node: AnyFlowNode, dragged: AnyFlowNode[]) => {
    setManual((current) => {
      const next = { ...current };
      for (const node of dragged) if (node.type !== "territory" && node.type !== "rest") next[node.id] = { ...node.position };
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
      <div ref={paneRef} className="h-full w-full" onKeyDown={onKeyDown}>
        <ReactFlow<AnyFlowNode, Edge>
          nodes={nodes}
          edges={edges as Edge[]}
          onNodesChange={onNodesChange}
          nodeTypes={nodeTypes}
          edgeTypes={edgeTypes}
          onMove={onMove}
          onNodeDragStop={onNodeDragStop}
          onNodeMouseEnter={(_, node) => node.type !== "territory" && node.type !== "rest" && setHovered(node.id)}
          onNodeMouseLeave={() => setHovered(null)}
          onSelectionChange={({ nodes: picked }) => setSelected(picked[0]?.id ?? null)}
          onNodeClick={(event, node) => {
            // Buttons on a card (its decision, the goal's counts) do their own thing.
            const target = event.target as HTMLElement;
            if (node.type === "territory" || node.type === "rest" || target.closest("button, a, input, select, textarea")) return;
            onOpenItem(node.id, event.currentTarget as HTMLElement);
          }}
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
            nodeColor={(node) => (node.type === "territory" || node.type === "rest" ? "transparent" : node.type === "intent" ? "var(--color-side)" : node.type === "divergence" ? "var(--color-attention-line)" : "var(--color-bone-shade)")}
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
