import type { LedgerEvent, RunPurpose } from "@keel/shared";
import type { RunState } from "../lib/loop-types";

/** What the ledger says about one run, folded from run.* events. */
export interface LedgerRun {
  runId: string;
  agentId: string;
  itemId: string | null;
  /** M6a: `run.queued` / `run.started` carry it; older kernels only ran tasks. */
  purpose: RunPurpose;
  state: RunState;
  /** When it was queued or started (the first event seen). */
  at: string;
  endedAt?: string;
  error?: string;
}

const FINAL_STATES = new Set<RunState>(["finished", "failed", "cancelled", "unsubmitted"]);
const PURPOSES = new Set<string>(["task", "review", "swarm_offer", "recommend"]);

function purposeOf(event: LedgerEvent): RunPurpose | null {
  const p = event.payload.purpose;
  return typeof p === "string" && PURPOSES.has(p) ? (p as RunPurpose) : null;
}

function itemOf(event: LedgerEvent): string | null {
  const p = event.payload;
  return (p.itemId as string | undefined) ?? (p.sliceId as string | undefined) ?? event.refId ?? null;
}

/**
 * Fold run events into per-run state. `run.finished` carries `submitted` (§12); a finished run
 * that did not submit is "unsubmitted", a failed one (`ok: false`, timeouts included) is "failed".
 */
export function foldRuns(events: LedgerEvent[], base: Record<string, LedgerRun> = {}): Record<string, LedgerRun> {
  let runs = base;
  let copied = false;
  const put = (run: LedgerRun) => {
    if (!copied) {
      runs = { ...runs };
      copied = true;
    }
    runs[run.runId] = run;
  };
  for (const event of events) {
    const runId = event.payload.runId;
    if (typeof runId !== "string" || !runId) continue;
    const prev = runs[runId];
    const purpose = purposeOf(event) ?? prev?.purpose ?? "task";
    switch (event.kind as string) {
      case "run.queued":
        put({ runId, agentId: event.actor, itemId: itemOf(event), purpose, state: "queued", at: event.at });
        break;
      case "run.started":
        put({ ...(prev ?? { at: event.at }), runId, agentId: event.actor, itemId: itemOf(event) ?? prev?.itemId ?? null, purpose, state: "running" });
        break;
      case "run.cancelled":
        if (prev) put({ ...prev, state: "cancelled", endedAt: event.at });
        break;
      case "run.finished": {
        if (prev?.state === "cancelled") break;
        const p = event.payload;
        // P1 kernels say the final state outright (a blocked run is "finished" without a submit);
        // older ones only had ok / submitted.
        const state: RunState = FINAL_STATES.has(p.state as RunState)
          ? (p.state as RunState)
          : p.ok === false
            ? "failed"
            : p.submitted === false
              ? "unsubmitted"
              : "finished";
        put({
          ...(prev ?? { at: event.at, agentId: event.actor, itemId: itemOf(event) }),
          runId,
          purpose,
          state,
          endedAt: event.at,
          error: typeof p.error === "string" ? p.error : undefined,
        });
        break;
      }
    }
  }
  return runs;
}

/** The newest run per card (by first-seen time). */
export function latestRunByItem(runs: Record<string, LedgerRun>): Map<string, LedgerRun> {
  const out = new Map<string, LedgerRun>();
  for (const run of Object.values(runs)) {
    // Task and peer-review runs sit on the card; offers and recommendations do not.
    if (!run.itemId || (run.purpose !== "task" && run.purpose !== "review")) continue;
    const prev = out.get(run.itemId);
    if (!prev || prev.at <= run.at) out.set(run.itemId, run);
  }
  return out;
}

/** Runs still waiting for their member, per agent. */
export function queuedByAgent(runs: Record<string, LedgerRun>): Map<string, number> {
  const out = new Map<string, number>();
  for (const run of Object.values(runs)) if (run.state === "queued") out.set(run.agentId, (out.get(run.agentId) ?? 0) + 1);
  return out;
}
