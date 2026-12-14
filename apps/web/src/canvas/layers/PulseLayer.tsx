import type { LedgerEvent,RunReads } from "@keel/shared";
import { ViewportPortal, useReactFlow } from "@xyflow/react";
import { useReducedMotion } from "motion/react";
import { useEffect, useRef, useState, type RefObject } from "react";
import { society } from "../../store/society";
import type { Rect,Spot } from "./spots";

export type PulseKind = "read" | "write" | "mail" | "attention" | "danger" | "decision";

const COLOR: Record<PulseKind, string> = {
  read: "var(--color-pulse-read)",
  write: "var(--color-write)",
  mail: "var(--color-pulse-mail)",
  attention: "var(--color-pulse-attention)",
  danger: "var(--color-danger)",
  decision: "var(--color-intent)",
};

type Point = { x: number; y: number };
type Endpoint = () => Point | null;

interface Pulse {
  id: number;
  kind: PulseKind;
  d: string;
  r: number;
  duration: number;
}

export interface PulseResolver {
  rectOf(id: string): Rect | null;
  spotOf(agentId: string): Spot | null;
  /** Flow-space point of the secretary dock, or null when it is not on screen. */
  secretary(): Point | null;
}

const center = (rect: Rect | null): Point | null => (rect ? { x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 } : null);

function curve(a: Point, b: Point, bend: number): string {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const cx = (a.x + b.x) / 2 - dy * bend;
  const cy = (a.y + b.y) / 2 + dx * bend;
  return `M${a.x} ${a.y} Q${cx} ${cy} ${b.x} ${b.y}`;
}

const THROTTLE_MS = 700;
const RESOLVE_TIMEOUT_MS = 2500;

/**
 * Transient pulses along real relations. Every pulse is caused by one live
 * ledger event; history is never replayed as motion.
 */
export function PulseLayer({ resolver }: { resolver: RefObject<PulseResolver> }) {
  const [pulses, setPulses] = useState<Pulse[]>([]);
  const flow = useReactFlow();
  const reduce = useReducedMotion();
  const recent = useRef(new Map<string, number>());
  const nextId = useRef(1);

  useEffect(() => {
    const timers = new Set<ReturnType<typeof setTimeout>>();

    const fire = (kind: PulseKind, from: Endpoint, to: Endpoint, key: string, bend = 0.16) => {
      const now = performance.now();
      const last = recent.current.get(key);
      // performance.now() starts at page load, so "never fired" must not read as t=0.
      if (last !== undefined && now - last < THROTTLE_MS) return;
      recent.current.set(key, now);
      const started = Date.now();
      const attempt = () => {
        const a = from();
        const b = to();
        if (!a || !b) {
          if (Date.now() - started < RESOLVE_TIMEOUT_MS) {
            const t = setTimeout(attempt, 150);
            timers.add(t);
          }
          return;
        }
        if (Math.hypot(b.x - a.x, b.y - a.y) < 24) return;
        const zoom = flow.getZoom();
        const distance = Math.hypot(b.x - a.x, b.y - a.y);
        const duration = Math.round(Math.min(1300, Math.max(650, distance * 0.9)));
        const pulse: Pulse = { id: nextId.current++, kind, d: curve(a, b, bend), r: Math.max(3.5, 4.5 / zoom), duration };
        setPulses((list) => [...list.slice(-24), pulse]);
        const t = setTimeout(() => setPulses((list) => list.filter((p) => p.id !== pulse.id)), duration + 600);
        timers.add(t);
      };
      attempt();
    };

    const r = () => resolver.current!;
    const item = (id: string | null | undefined): Endpoint => () => (id ? center(r().rectOf(id)) : null);
    const agent = (id: string): Endpoint => () => r().spotOf(id);
    const isMember = (id: string) => Boolean(r().spotOf(id));

    const onEvent = (event: LedgerEvent) => {
      const p = event.payload;
      switch (event.kind as string) {
        case "run.progress":
        case "artifact.added":
        case "item.submitted":
          if (isMember(event.actor) && event.refId) {
            fire("write", agent(event.actor), item(event.refId), `write:${event.actor}:${event.refId}`, 0.14);
          }
          break;
        case "run.started": {
          const reads = p.reads as RunReads | undefined;
          if (reads?.intentId && isMember(event.actor)) {
            fire("read", item(reads.intentId), agent(event.actor), `read:${event.actor}`, 0.12);
          }
          break;
        }
        case "item.created":
        case "proposal.submitted":
        case "item.amended":
          if (isMember(event.actor) && event.refId) {
            fire("write", agent(event.actor), item(event.refId), `write:${event.actor}:${event.refId}`, 0.14);
          }
          break;
        case "mail.sent": {
          const to = String(p.to ?? "");
          if (isMember(event.actor) && isMember(to)) fire("mail", agent(event.actor), agent(to), `mail:${event.actor}:${to}`, 0.34);
          break;
        }
        case "divergence.opened":
          fire("attention", item(event.refId), () => r().secretary(), `secretary:${event.refId}`, -0.18);
          break;
        case "highlight.flagged":
          fire("attention", item(event.refId), () => r().secretary(), `secretary:${event.refId}`, -0.18);
          break;
        case "task.blocked":
          fire("danger", item(event.refId), () => r().secretary(), `secretary:${event.refId}`, -0.18);
          break;
        case "sovereign.decided": {
          const intent = [...society.getState().items.values()].find((i) => i.zone === "intent" && i.status === "active");
          if (intent) fire("decision", item(event.refId), item(intent.id), `decided:${event.refId}`, 0.1);
          break;
        }
        default:
          break;
      }
    };

    const unsubscribe = society.onLiveEvent(onEvent);
    return () => {
      unsubscribe();
      for (const t of timers) clearTimeout(t);
    };
  }, [flow, resolver]);

  return (
    <ViewportPortal>
      <svg className="pointer-events-none absolute top-0 left-0 overflow-visible" width="1" height="1" aria-hidden="true">
        {pulses.map((pulse) => (
          <PulseMark key={pulse.id} pulse={pulse} reduce={Boolean(reduce)} />
        ))}
      </svg>
    </ViewportPortal>
  );
}

function PulseMark({ pulse, reduce }: { pulse: Pulse; reduce: boolean }) {
  const travel = useRef<SVGAnimateMotionElement>(null);
  const fade = useRef<SVGAnimateElement>(null);
  useEffect(() => {
    // Inserted after document load: SMIL must be started explicitly.
    travel.current?.beginElement();
    fade.current?.beginElement();
  }, []);
  const color = COLOR[pulse.kind];
  const total = pulse.duration + 500;
  const dur = `${pulse.duration}ms`;
  return (
    <g>
      <path
        d={pulse.d}
        fill="none"
        stroke={color}
        strokeWidth={reduce ? 3 : 2}
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
        style={{ animation: `keel-pulse-path ${total}ms ease-out forwards` }}
      />
      {!reduce && (
        <circle r={pulse.r} fill={color} opacity="0">
          <animateMotion
            ref={travel}
            begin="indefinite"
            dur={dur}
            fill="freeze"
            path={pulse.d}
            keyPoints="0;1"
            keyTimes="0;1"
            calcMode="spline"
            keySplines="0.45 0 0.25 1"
          />
          <animate ref={fade} attributeName="opacity" begin="indefinite" values="0;1;1;0" keyTimes="0;0.08;0.85;1" dur={dur} fill="freeze" />
        </circle>
      )}
    </g>
  );
}
