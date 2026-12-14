import type { AgentDescriptor, BoardItem } from "@keel/shared";
import { awaitingReview } from "../../lib/loop-types";
import type { AgentRun } from "../../store/society";
import type { LedgerRun } from "../../store/loop-runs";

/** What a member is doing right now, in the order it matters to the person watching. */
export type Activity =
  | { kind: "reviewing"; itemId: string; ownerId: string | null }
  | { kind: "working"; itemId: string }
  | { kind: "reading"; itemId: string }
  | { kind: "running" }
  | { kind: "blocked"; itemId: string }
  | { kind: "submitted"; itemId: string }
  | { kind: "holding"; itemId: string }
  | { kind: "error" }
  | { kind: "idle" };

export function activityOf(
  agent: AgentDescriptor,
  items: Map<string, BoardItem>,
  running: Record<string, AgentRun>,
  runs: Record<string, LedgerRun>,
): Activity {
  const run = running[agent.id];
  const target = run?.sliceId && items.has(run.sliceId) ? run.sliceId : null;
  if (run && target) {
    const purpose = runs[run.runId]?.purpose;
    const item = items.get(target)!;
    if (purpose === "review") return { kind: "reviewing", itemId: target, ownerId: item.owner && item.owner !== agent.id ? item.owner : null };
    if ((purpose === "task" || purpose === "self_check") && item.owner === agent.id) return { kind: "working", itemId: target };
    return { kind: "reading", itemId: target };
  }
  let held: string | null = null;
  let stuck: string | null = null;
  for (const item of items.values()) {
    if (item.owner !== agent.id || item.status !== "active") continue;
    held = item.id;
    if (item.ownerState === "waiting") stuck = item.id;
  }
  if (run) return { kind: "running" };
  // A stuck card outranks anything else the member holds: it is the one waiting on you.
  if (stuck) return { kind: "blocked", itemId: stuck };
  if (held) return awaitingReview(items.get(held)!) ? { kind: "submitted", itemId: held } : { kind: "holding", itemId: held };
  if (agent.status === "error") return { kind: "error" };
  return { kind: "idle" };
}

/** The card a member is at, if any: the one being worked on or reviewed, else the one held. */
export function cardOf(activity: Activity): string | null {
  return "itemId" in activity ? activity.itemId : null;
}
