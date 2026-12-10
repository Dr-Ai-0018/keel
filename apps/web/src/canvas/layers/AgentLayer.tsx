import { ViewportPortal } from "@xyflow/react";
import { motion, useReducedMotion } from "motion/react";
import type { AgentDescriptor } from "@keel/shared";
import { agentInitials, actorName } from "../../lib/labels";
import { useUi } from "../../app/ui";
import { useScene } from "../scene";
import type { Spot } from "./spots";

const SIZE = 36;

function describe(agent: AgentDescriptor, spot: Spot, sliceTitle: string | undefined, running: boolean): string {
  const name = actorName(agent.id) === agent.id ? agent.name : actorName(agent.id);
  if (spot.mode === "owner") return `${name}：持有「${sliceTitle ?? "切片"}」${running ? "，正在运行" : ""}`;
  if (spot.mode === "visiting") return `${name}：正在阅读「${sliceTitle ?? "切片"}」`;
  return running ? `${name}：被唤醒，正在运行` : `${name}：休息中`;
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
        const label = `${describe(agent, spot, sliceTitle, isRunning)}${queued > 0 ? `，还有 ${queued} 项排队` : ""}`;
        const ring =
          spot.mode === "owner" ? "border-write border-2" : spot.mode === "visiting" ? "border-read/60 border-2 border-dashed" : "border-line-strong";
        return (
          <motion.button
            key={agent.id}
            type="button"
            aria-label={`${label}。打开成员面板`}
            title={label}
            onClick={(event) => ui.openAgent(agent.id, { returnFocus: event.currentTarget })}
            className="group nodrag nopan pointer-events-auto absolute top-0 left-0 flex flex-col items-center focus-visible:outline-none"
            style={{ width: SIZE, zIndex: 10 }}
            initial={false}
            animate={{ x: spot.x - SIZE / 2, y: spot.y - SIZE / 2 }}
            transition={reduce ? { duration: 0 } : { type: "spring", stiffness: 90, damping: 18, mass: 0.9 }}
          >
            <span
              className={`relative grid place-items-center rounded-full bg-surface text-[12px] font-semibold text-ink shadow-[var(--shadow-float)] ${ring} group-focus-visible:outline-2 group-focus-visible:outline-offset-2 group-focus-visible:outline-intent`}
              style={{ width: SIZE, height: SIZE }}
            >
              {agentInitials(agent)}
              {queued > 0 && (
                <span
                  aria-hidden="true"
                  data-queue={queued}
                  className="absolute -top-1.5 -right-2 min-w-[18px] rounded-full border-2 border-surface bg-ink px-1 text-[10px] leading-[14px] font-semibold text-white tabular-nums"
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
              <span className="mt-1 rounded bg-canvas/80 px-1 text-[11px] whitespace-nowrap text-ink-2">
                {actorName(agent.id) === agent.id ? agent.name : actorName(agent.id)}
              </span>
            )}
          </motion.button>
        );
      })}
    </ViewportPortal>
  );
}
