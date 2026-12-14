import type { BoardItem } from "@keel/shared";
import { awaitingReview } from "../lib/loop-types";
import type { NeedsTone } from "../loop/needs-you";
import type { LedgerRun } from "../store/loop-runs";
import { DONE_RANK } from "./layout";

export const RANK = { needsYou: 0, inProgress: 1, held: 2, unclaimed: 3, closed: 4, done: DONE_RANK } as const;

export function isBlocked(item: BoardItem): boolean {
  return item.status === "active" && !!item.owner && item.ownerState === "waiting";
}

/**
 * How close to the goal a task sits: stuck or waiting on you first, then in progress
 * (running, queued or under review), held by someone, unclaimed; done ones last.
 */
export function taskRank(item: BoardItem, latestRun: LedgerRun | undefined, needs: Map<string, NeedsTone>): number {
  if (item.status === "resolved") return RANK.done;
  if (item.status !== "active") return RANK.closed;
  if (needs.has(item.id) || isBlocked(item)) return RANK.needsYou;
  const live = latestRun?.state === "queued" || latestRun?.state === "running";
  if (live || awaitingReview(item)) return RANK.inProgress;
  if (item.owner) return RANK.held;
  return RANK.unclaimed;
}
