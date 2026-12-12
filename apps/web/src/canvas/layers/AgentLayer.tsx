import { t } from "../../lib/i18n";
import type { AgentDescriptor } from "@keel/shared";
import { ViewportPortal } from "@xyflow/react";
import { motion, useReducedMotion } from "motion/react";
import { useUi } from "../../app/ui";
import { actorName, agentInitials } from "../../lib/labels";
import { useScene } from "../scene";
import type { Spot } from "./spots";

const SIZE = 36;

function describe(agent: AgentDescriptor, spot: Spot, sliceTitle: string | undefined, running: boolean): string {
  const name = actorName(agent.id) === agent.id ? agent.name : actorName(agent.id);
  if (spot.mode === "owner") return t("agentLayer.assigned", { value1: name, value2: sliceTitle ?? t("agentLayer.task"), value3: running ? t("agentLayer.running") : "" });
  if (spot.mode === "visiting") return t("agentLayer.reading", { value1: name, value2: sliceTitle ?? t("agentLayer.task") });
  return running ? t("agentLayer.runningAfterBeingNotified", { value1: name }) : t("agentLayer.idle", { value1: name });
}

/** Members as tokens on the shared ground. They walk; they are not seated by the UI. */
export function AgentLayer({ members, spots }: { members: AgentDescriptor[]; spots: Map<string, Spot> }) {
  const { level, running, items, queues } = useScene();
  const ui = useUi();
  const reduce = useReducedMotion();

  return (
    <ViewportPortal>
      {members.map((agent) => {
        const spot = spots.get(agent.id);
        if (!spot) return null;
        const isRunning = Boolean(running[agent.id]);
        const sliceTitle = spot.sliceId ? items.get(spot.sliceId)?.title : undefined;
        const queued = queues.get(agent.id) ?? 0;
        const label = `${describe(agent, spot, sliceTitle, isRunning)}${queued > 0 ? t("agentLayer.moreQueued", { value1: queued }) : ""}`;
        const ring =
          spot.mode === "owner" ? "border-write border-2" : spot.mode === "visiting" ? "border-read/60 border-2 border-dashed" : "border-line-strong";
        return (
          <motion.button
            key={agent.id}
            type="button"
            aria-label={t("agentLayer.openMemberDetails", { value1: label })}
            title={label}
            onClick={(event) => ui.openAgent(agent.id, { returnFocus: event.currentTarget })}
            className="group nodrag nopan pointer-events-auto absolute top-0 left-0 flex flex-col items-center focus-visible:outline-none"
            style={{ width: SIZE, zIndex: 10 }}
            initial={false}
            animate={{ x: spot.x - SIZE / 2, y: spot.y - SIZE / 2 }}
            transition={reduce ? { duration: 0 } : { type: "spring", stiffness: 90, damping: 18, mass: 0.9 }}
          >
            <span
              className={`relative grid place-items-center rounded-full bg-surface text-label font-semibold text-ink shadow-[var(--shadow-float)] ${ring} group-focus-visible:outline-2 group-focus-visible:outline-offset-2 group-focus-visible:outline-intent`}
              style={{ width: SIZE, height: SIZE }}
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
              {(isRunning || agent.status === "error") && (
                <span
                  aria-hidden="true"
                  className={`absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full border-2 border-surface ${
                    agent.status === "error" && !isRunning ? "bg-danger" : "bg-write keel-breathe"
                  }`}
                />
              )}
            </span>
            {level !== "overview" && (
              <span className="mt-1 rounded bg-canvas/80 px-1 text-meta whitespace-nowrap text-ink-2">
                {actorName(agent.id) === agent.id ? agent.name : actorName(agent.id)}
              </span>
            )}
          </motion.button>
        );
      })}
    </ViewportPortal>
  );
}
