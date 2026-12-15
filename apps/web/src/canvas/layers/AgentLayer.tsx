import { t } from "../../lib/i18n";
import type { AgentDescriptor } from "@keel/shared";
import { ViewportPortal, useViewport } from "@xyflow/react";
import { animate, motion, useMotionValue, useReducedMotion, type AnimationPlaybackControls } from "motion/react";
import { memo, useEffect, useMemo, useRef } from "react";
import { useUi } from "../../app/ui";
import { actorName, agentColor, agentInitials } from "../../lib/labels";
import { useSociety } from "../../store/society";
import { useScene } from "../scene";
import { activityOf } from "./activity";
import { statusText, todayText } from "./MemberBar";
import { MemberTipContent, Tip } from "../../app/Tip";
import { dayKey } from "../../store/member-tally";
import { FAR_SEATS, SEAT_GAP, besideAt, farSeatSize, type Rect, type Spot } from "./spots";
import { WALK_EASE, arcBetween, idleRhythm, walkSeconds } from "./walk";
import { BREATHE_PERIOD, phaseFromId } from "../../lib/phase";

const SIZE = 36;
const MIN_ON_SCREEN = 24;
const STILL = { x: 0, y: 0 };
const SETTLE = { duration: 0.3 };
/** A card's inner padding at the side and top, and its status line's height before it is scaled up. */
const CARD_PAD = 12;
const HEADER_H = 20;

interface WalkerProps {
  agent: AgentDescriptor;
  spot: Spot;
  label: string;
  /** Hover hint: full name, what the member is doing, how today has gone. */
  name: string;
  status: string;
  today: string;
  running: boolean;
  error: boolean;
  queued: number;
  showName: boolean;
  /** Scale that keeps the token at least MIN_ON_SCREEN pixels across at the current zoom. */
  grow: number;
  /** Moved from its spot without walking: zoomed far out, a token on a card stands beside the title. */
  shift: { x: number; y: number };
  hidden: boolean;
  cards: () => Rect[];
  onOpen: (el: HTMLElement) => void;
}

/**
 * One member on the ground. It walks to where it is needed along an arc that steers
 * round the cards, quick at first and slowing as it arrives; at rest it sways a little.
 * Positions go straight to motion values, so walking never re-renders React.
 */
const Walker = memo(function Walker({ agent, spot, label, name, status, today, running, error, queued, showName, grow, shift, hidden, cards, onOpen }: WalkerProps) {
  const reduce = useReducedMotion();
  const x = useMotionValue(spot.x - SIZE / 2);
  const y = useMotionValue(spot.y - SIZE / 2);
  const walk = useRef<AnimationPlaybackControls | null>(null);
  const cardsRef = useRef(cards);
  cardsRef.current = cards;

  useEffect(() => {
    const to = { x: spot.x - SIZE / 2, y: spot.y - SIZE / 2 };
    walk.current?.stop();
    const from = { x: x.get(), y: y.get() };
    if (reduce || (from.x === to.x && from.y === to.y)) {
      x.set(to.x);
      y.set(to.y);
      return;
    }
    // The arc is planned on the token's centre, against the cards as they are now.
    const half = SIZE / 2;
    const at = arcBetween({ x: from.x + half, y: from.y + half }, { x: to.x + half, y: to.y + half }, cardsRef.current());
    walk.current = animate(0, 1, {
      duration: walkSeconds(from, to),
      ease: WALK_EASE,
      onUpdate: (p) => {
        const pt = at(p);
        x.set(pt.x - half);
        y.set(pt.y - half);
      },
    });
    return () => walk.current?.stop();
  }, [spot.x, spot.y, reduce, x, y]);

  const idle = spot.mode === "resting" && !reduce;
  const { swayTo, swayFor } = useMemo(() => {
    const r = idleRhythm(agent.id);
    return {
      swayTo: { x: [0, r.dx, 0], y: [0, r.dy, 0] },
      swayFor: { duration: r.seconds, delay: r.delay, repeat: Infinity, repeatType: "mirror" as const, ease: "easeInOut" as const },
    };
  }, [agent.id]);
  const ring =
    spot.mode === "owner"
      ? "border-2"
      : spot.mode === "reviewing"
        ? "border-2 border-dashed"
        : spot.mode === "visiting"
          ? "border-2 border-dashed opacity-90"
          : "border";

  return (
    <Tip content={<MemberTipContent name={name} status={status} today={today} />}>
    <motion.button
      type="button"
      data-agent={agent.id}
      data-mode={spot.mode}
      data-card={spot.sliceId ?? undefined}
      aria-label={t("agentLayer.openMemberDetails", { value1: label })}
      onClick={(event) => onOpen(event.currentTarget)}
      className="group nodrag nopan pointer-events-auto absolute top-0 left-0 flex flex-col items-center focus-visible:outline-none"
      style={{ width: SIZE, zIndex: 10, x, y, translate: `${shift.x}px ${shift.y}px`, visibility: hidden ? "hidden" : undefined }}
    >
      <motion.span
        className={`relative grid place-items-center rounded-full bg-surface text-label font-semibold text-ink shadow-[var(--shadow-float)] ${ring} group-focus-visible:outline-2 group-focus-visible:outline-offset-2 group-focus-visible:outline-intent`}
        // On a card it holds, the token sits inside the card's bottom row, so it is drawn a size smaller.
        style={{ width: SIZE, height: SIZE, scale: grow, borderColor: spot.mode === "resting" ? "var(--color-line-strong)" : agentColor(agent.id) }}
        initial={false}
        animate={idle ? swayTo : STILL}
        transition={idle ? swayFor : SETTLE}
      >
        {agentInitials(agent)}
        {queued > 0 && (
          <span
            aria-hidden="true"
            data-queue={queued}
            className="absolute -top-1.5 -right-2 min-w-[18px] rounded-full border-2 border-surface bg-ink px-1 text-meta leading-[14px] font-semibold text-white tabular-nums"
          >
            +{queued}
          </span>
        )}
        {(running || error) && (
          <span
            aria-hidden="true"
            className={`absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full border-2 border-surface ${error && !running ? "bg-danger" : "bg-write keel-breathe"}`}
            style={{ animationDelay: phaseFromId(agent.id, BREATHE_PERIOD) }}
          />
        )}
      </motion.span>
      {showName && spot.mode !== "owner" && (
        <span className="rounded bg-canvas/80 px-1 text-meta whitespace-nowrap text-ink-2" style={{ marginTop: 4 + (SIZE * (grow - 1)) / 2 }}>
          {actorName(agent.id) === agent.id ? agent.name : actorName(agent.id)}
        </span>
      )}
    </motion.button>
    </Tip>
  );
});

/** Members as tokens on the shared ground. They walk; they are not seated by the UI. */
export function AgentLayer({ members, spots, cards }: { members: AgentDescriptor[]; spots: Map<string, Spot>; cards: () => Rect[] }) {
  const { level, running, items, queues } = useScene();
  const runs = useSociety((s) => s.runs);
  const tally = useSociety((s) => s.memberTally);
  const day = dayKey(Date.now());
  const ui = useUi();
  const title = (id: string) => items.get(id)?.title ?? id;
  // However far out the canvas is zoomed, a member stays at least MIN_ON_SCREEN pixels across.
  const { zoom } = useViewport();
  const grow = Math.round(Math.max(1, MIN_ON_SCREEN / (SIZE * zoom)) * 50) / 50;
  // A holder's token sits inside its card, a size smaller, but never below that minimum either.
  const ownerGrow = Math.round(Math.max(0.75, MIN_ON_SCREEN / (SIZE * zoom)) * 50) / 50;
  // Zoomed far out a card loses its bottom row: whoever is on it moves up to the end of the
  // title line, below the status, where the title leaves room (see the card).
  const far = level === "overview";
  const seatSize = farSeatSize(zoom);
  const keyScale = Math.min(2.5, Math.max(1, 10 / (11 * zoom)));
  const farShift = (spot: Spot) => {
    if (!far || !spot.card || spot.seat === undefined) return STILL;
    const { card, seat } = spot;
    if (spot.beside) {
      const at = besideAt(card, seat, seatSize);
      return { x: at.x - spot.x, y: at.y - spot.y };
    }
    const x = card.x + card.w - CARD_PAD - seatSize / 2 - seat * (seatSize + SEAT_GAP);
    const belowStatus = card.y + CARD_PAD + HEADER_H * keyScale + 3 + seatSize / 2;
    const y = Math.max(card.y + card.h - 8 - seatSize / 2, belowStatus);
    return { x: x - spot.x, y: y - spot.y };
  };

  return (
    <ViewportPortal>
      {members.map((agent) => {
        const spot = spots.get(agent.id);
        if (!spot) return null;
        const queued = queues.get(agent.id) ?? 0;
        const name = actorName(agent.id) === agent.id ? agent.name : actorName(agent.id);
        const status = `${statusText(activityOf(agent, items, running, runs), title)}${queued > 0 ? t("agentLayer.moreQueued", { value1: queued }) : ""}`;
        const label = t("memberBar.nameStatus", { value1: name, value2: status });
        return (
          <Walker
            key={agent.id}
            agent={agent}
            spot={spot}
            label={label}
            name={name}
            status={status}
            today={todayText(tally, agent.id, day)}
            running={Boolean(running[agent.id])}
            error={agent.status === "error"}
            queued={queued}
            showName={level !== "overview" && spot.mode === "resting"}
            grow={far && spot.card ? Math.round((seatSize / SIZE) * 50) / 50 : spot.mode === "owner" ? ownerGrow : grow}
            shift={farShift(spot)}
            // The member bar still lists whoever is left out here.
            hidden={far && (spot.seat ?? 0) >= FAR_SEATS}
            cards={cards}
            onOpen={(el) => ui.openAgent(agent.id, { returnFocus: el })}
          />
        );
      })}
    </ViewportPortal>
  );
}
