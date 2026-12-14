import type { BoardItem } from "@keel/shared";
import type { TaskStage } from "../loop/stages";
import { DONE_RANK } from "./layout";

/** Nearest the goal first: stuck or waiting on you, someone on it, nobody on it; finished last. */
export const STAGE_RANK: Record<TaskStage, number> = { needsYou: 0, underway: 1, unclaimed: 2, closed: 3, done: DONE_RANK };

export function isBlocked(item: BoardItem): boolean {
  return item.status === "active" && !!item.owner && item.ownerState === "waiting";
}
