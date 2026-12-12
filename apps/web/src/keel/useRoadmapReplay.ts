import type { LedgerEvent } from "@keel/shared";
import { useCallback, useMemo, useState } from "react";
import { api } from "../lib/api";

export function useRoadmapReplay(liveEvents: LedgerEvent[]) {
  // Replay: full ledger, fetched the first time the scrubber is touched.
  const [history, setHistory] = useState<LedgerEvent[] | null>(null);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [replaySeq, setReplaySeq] = useState<number | null>(null);
  const loadHistory = useCallback(async () => {
    if (history || loadingHistory) return;
    setLoadingHistory(true);
    try {
      const all: LedgerEvent[] = [];
      let after = 0;
      for (;;) {
        const page = await api.events(after, 500);
        all.push(...page);
        if (page.length < 500) break;
        after = page[page.length - 1]!.seq;
      }
      setHistory(all);
    } finally {
      setLoadingHistory(false);
    }
  }, [history, loadingHistory]);

  const ledger = useMemo(() => {
    if (!history) return null;
    const after = history.at(-1)?.seq ?? 0;
    const tail = liveEvents.filter((e) => e.seq > after);
    return tail.length ? [...history, ...tail] : history;
  }, [history, liveEvents]);

  return { ledger, loadingHistory, replaySeq, setReplaySeq, loadHistory };
}
