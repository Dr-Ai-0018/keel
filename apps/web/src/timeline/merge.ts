import type { LedgerEvent } from "@keel/shared";

export type Entry = { event: LedgerEvent; text: string; times: number };

/** The same sentence several times in a row becomes one line with "×3". */
export function mergeRepeats(events: LedgerEvent[], describe: (event: LedgerEvent) => string): Entry[] {
  const out: Entry[] = [];
  for (const event of events) {
    const text = describe(event);
    const last = out.at(-1);
    if (last && last.text === text && last.event.refId === event.refId) last.times += 1;
    else out.push({ event, text, times: 1 });
  }
  return out;
}
