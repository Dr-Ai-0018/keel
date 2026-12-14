import type { LedgerEvent } from "@keel/shared";

/** What one member got through on one day. */
export interface DayTally {
  /** Cards of theirs that were finished (approved, or done without review). */
  done: number;
  /** Reviews they gave someone else's work. */
  reviewed: number;
  /** Times their work came back with changes requested. */
  sentBack: number;
}

/** member id → local day → tally. Folded from the whole ledger, so it is not limited to the recent event window. */
export type MemberTally = Record<string, Record<string, DayTally>>;

const EMPTY: DayTally = { done: 0, reviewed: 0, sentBack: 0 };

/** The local calendar day of a timestamp, as a map key. */
export function dayKey(at: string | number | Date): string {
  const d = new Date(at);
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

export function tallyOn(tally: MemberTally, agentId: string, day: string): DayTally {
  return tally[agentId]?.[day] ?? EMPTY;
}

export function foldTally(events: LedgerEvent[], base: MemberTally = {}): MemberTally {
  let out = base;
  let copied = false;
  const bump = (agentId: unknown, at: string, field: keyof DayTally) => {
    if (typeof agentId !== "string" || !agentId) return;
    if (!copied) {
      out = { ...out };
      copied = true;
    }
    const day = dayKey(at);
    const days = { ...out[agentId] };
    days[day] = { ...(days[day] ?? EMPTY), [field]: (days[day]?.[field] ?? 0) + 1 };
    out[agentId] = days;
  };
  for (const event of events) {
    const p = event.payload;
    if (event.kind === "owner.released" && p.nextState === "done") {
      bump(p.previousOwner ?? event.actor, event.at, "done");
    } else if (event.kind === "item.reviewed" && p.auto !== true && p.check !== true) {
      // A failed acceptance command is the machine's verdict, not a review.
      bump(p.by ?? event.actor, event.at, "reviewed");
      if (p.verdict === "changes") bump(p.previousOwner, event.at, "sentBack");
    }
  }
  return out;
}
