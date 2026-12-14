import type { BoardItem } from "@keel/shared";
import { useMemo } from "react";
import { awaitingReview } from "../lib/loop-types";
import type { LedgerRun } from "../store/loop-runs";
import { useSociety } from "../store/society";
import { useLatestRuns } from "./hooks";
import { useNeedsYou, type NeedsTone } from "./needs-you";

/**
 * Where a task stands, coarse on purpose so a card does not change stage every time
 * a run is queued, starts or ends: stuck or waiting on you, someone on it, nobody on it, finished.
 */
export type TaskStage = "needsYou" | "underway" | "unclaimed" | "closed" | "done";

export function taskStage(item: BoardItem, latestRun: LedgerRun | undefined, needs: Map<string, NeedsTone>): TaskStage {
  if (item.status === "resolved") return "done";
  if (item.status !== "active") return "closed";
  if (needs.has(item.id) || (item.owner && item.ownerState === "waiting")) return "needsYou";
  const live = latestRun?.state === "queued" || latestRun?.state === "running";
  if (item.owner || live || awaitingReview(item)) return "underway";
  return "unclaimed";
}

export interface TaskStages {
  /** Stage of every task card. */
  byItem: Map<string, TaskStage>;
  /** Tasks someone is on and nothing waits on you: "in progress" wherever it is shown. */
  underway: number;
}

export function useTaskStages(): TaskStages {
  const items = useSociety((s) => s.items);
  const latest = useLatestRuns();
  const needs = useNeedsYou().byItem;
  return useMemo(() => {
    const byItem = new Map<string, TaskStage>();
    let underway = 0;
    for (const item of items.values()) {
      if (item.zone !== "tasks") continue;
      const stage = taskStage(item, latest.get(item.id), needs);
      byItem.set(item.id, stage);
      if (stage === "underway") underway += 1;
    }
    return { byItem, underway };
  }, [items, latest, needs]);
}
