import type { SecretaryBriefing } from "@keel/shared";
import { useMemo } from "react";
import { useSociety } from "../store/society";
import { useLoopInbox, type InboxEntry } from "./hooks";

export type NeedsTone = "danger" | "attention";

export interface NeedsYou {
  /** Task work waiting on you, without blocks the assistant has already reported. */
  inbox: InboxEntry[];
  /** The assistant's open reports, newest first. */
  briefings: SecretaryBriefing[];
  /** The cards behind them, red when something is stuck or failed. */
  byItem: Map<string, NeedsTone>;
  /** How many things are waiting; every place that shows a count uses this one. */
  count: number;
}

const DANGER_KINDS = new Set<InboxEntry["kind"]>(["blocked", "failed"]);

/**
 * Everything waiting on the human, in one list: the assistant's reports and the task
 * work that needs a decision. The assistant, the activity bar and the goal card all
 * count from here, so they always agree.
 */
export function useNeedsYou(): NeedsYou {
  const allBriefings = useSociety((s) => s.briefings);
  const loopInbox = useLoopInbox();
  return useMemo(() => {
    const briefings = allBriefings.filter((b) => b.status === "open").sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const reportedBlocks = new Set(briefings.filter((b) => b.triggerKind === "task.blocked").map((b) => b.refItemId));
    // A block the assistant already reported is one thing to deal with, not two.
    const inbox = loopInbox.filter((entry) => entry.kind !== "blocked" || !reportedBlocks.has(entry.itemId));

    const byItem = new Map<string, NeedsTone>();
    const mark = (itemId: string, tone: NeedsTone) => {
      if (!itemId || byItem.get(itemId) === "danger") return;
      byItem.set(itemId, tone);
    };
    for (const entry of inbox) mark(entry.itemId, DANGER_KINDS.has(entry.kind) ? "danger" : "attention");
    for (const briefing of briefings) mark(briefing.refItemId, briefing.triggerKind === "task.blocked" ? "danger" : "attention");
    return { inbox, briefings, byItem, count: inbox.length + briefings.length };
  }, [allBriefings, loopInbox]);
}
