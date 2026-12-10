import { useMemo } from "react";
import { awaitingReview, needsApproval } from "../lib/loop-types";
import { useSociety } from "../store/society";
import { latestRunByItem, queuedByAgent, type LedgerRun } from "../store/loop-runs";
import { peerReviewing } from "./status";

/** The newest run on each card (memoised on the store's runs, never a fresh Map per render). */
export function useLatestRuns(): Map<string, LedgerRun> {
  const runs = useSociety((s) => s.runs);
  return useMemo(() => latestRunByItem(runs), [runs]);
}

export type InboxKind = "review" | "approve" | "unsubmitted" | "failed";

export interface InboxEntry {
  itemId: string;
  kind: InboxKind;
  title: string;
  agentId: string | null;
}

const INBOX_ORDER: Record<InboxKind, number> = { review: 0, approve: 1, unsubmitted: 2, failed: 3 };

/**
 * Loop work that waits on the human: reviews, subtask approvals, and runs that ended without
 * submitting or failed (Q5: remind, never re-run on our own).
 */
export function useLoopInbox(): InboxEntry[] {
  const items = useSociety((s) => s.items);
  const latest = useLatestRuns();
  return useMemo(() => {
    const out: InboxEntry[] = [];
    for (const item of items.values()) {
      if (item.zone !== "tasks" || item.status !== "active") continue;
      const run = latest.get(item.id);
      // A member reviewing it right now (M6a peer review) is not yet the human's business.
      if (awaitingReview(item) && peerReviewing(run)) continue;
      if (awaitingReview(item)) out.push({ itemId: item.id, kind: "review", title: item.title, agentId: item.owner ?? run?.agentId ?? null });
      else if (needsApproval(item)) out.push({ itemId: item.id, kind: "approve", title: item.title, agentId: item.author });
      else if (item.owner && item.ownerState !== "waiting" && run?.state === "unsubmitted") out.push({ itemId: item.id, kind: "unsubmitted", title: item.title, agentId: run.agentId });
      else if (item.owner && run?.state === "failed") out.push({ itemId: item.id, kind: "failed", title: item.title, agentId: run.agentId });
    }
    return out.sort((a, b) => INBOX_ORDER[a.kind] - INBOX_ORDER[b.kind]);
  }, [items, latest]);
}

/** Waiting runs per member: the kernel's `queueLength` when it sends one (§12), else counted from the ledger. */
export function useQueueLengths(): Map<string, number> {
  const agents = useSociety((s) => s.agents);
  const runs = useSociety((s) => s.runs);
  return useMemo(() => {
    const counted = queuedByAgent(runs);
    const out = new Map<string, number>();
    for (const agent of agents) {
      const reported = (agent as { queueLength?: unknown }).queueLength;
      out.set(agent.id, typeof reported === "number" ? reported : (counted.get(agent.id) ?? 0));
    }
    return out;
  }, [agents, runs]);
}
