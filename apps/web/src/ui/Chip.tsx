import type { ReactNode } from "react";

/**
 * neutral: grey, the default for anything that is not a state.
 * attention: waiting on you. danger: stuck or failed. write: done, passed, submitted.
 * intent: something you switched on (e.g. automation on).
 */
export type ChipTone = "neutral" | "attention" | "danger" | "write" | "intent";

/** The one small label: same height and radius everywhere. */
export function Chip({ tone = "neutral", children, className = "" }: { tone?: ChipTone; children: ReactNode; className?: string }) {
  return <span className={`chip chip-${tone} ${className}`}>{children}</span>;
}
