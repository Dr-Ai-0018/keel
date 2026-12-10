import { useMemo } from "react";
import { useSociety } from "../store/society";
import { latestRunByItem, queuedByAgent, type LedgerRun } from "../store/loop-runs";

/** The newest run on each card (memoised on the store's runs, never a fresh Map per render). */
export function useLatestRuns(): Map<string, LedgerRun> {
  const runs = useSociety((s) => s.runs);
  return useMemo(() => latestRunByItem(runs), [runs]);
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
