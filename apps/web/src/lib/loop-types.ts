/**
 * Core-loop wire types (docs/plans/keel-core-loop.md §12, "定稿对齐").
 *
 * They live in the web app on purpose: the kernel half (P1) is being built in parallel and
 * will move its own versions into `@keel/shared`. When that lands these should be replaced
 * by the shared ones; until then nothing here is imported by the kernel.
 */
import type { BoardItem, KeelPayload, LedgerEvent } from "@keel/shared";

export type RunState = "queued" | "running" | "finished" | "failed" | "cancelled" | "unsubmitted";

/** A run that is still going (or waiting to). */
export const LIVE_RUN_STATES: readonly RunState[] = ["queued", "running"];

export interface RunSummary {
  runId: string;
  agentId: string;
  itemId: string | null;
  state: RunState;
  startedAt: string | null;
  durationMs: number | null;
  /** Truncated output, or the member's submit summary. */
  summary: string;
}

export type ArtifactKind = "diff" | "doc" | "test" | "note";

export interface RunArtifact {
  title: string;
  kind: ArtifactKind;
  body?: string;
  path?: string;
  at?: string;
}

export interface RunProgress {
  text: string;
  at: string;
}

/** The ```keel-result {...}``` block the kernel parses off the end of the output (§4.3). */
export type ResultBlock = Record<string, unknown>;

export interface RunDetail extends RunSummary {
  output: string;
  resultBlock: ResultBlock | null;
  /** Not promised by §12; shown when present, otherwise rebuilt from the ledger. */
  progress?: RunProgress[];
  artifacts?: RunArtifact[];
  error?: string;
}

export interface AssignInput {
  agentId: string;
  skipReview?: boolean;
  timeoutMs?: number;
}

export interface AssignResult {
  runId: string;
  queued: boolean;
  item: BoardItem;
}

export type ReviewVerdict = "approve" | "changes";

export interface ReviewResult {
  item: BoardItem;
  event: LedgerEvent;
  /** Present when "changes" sent the card straight back to its member. */
  runId?: string;
}

export interface CreateItemInput {
  title: string;
  summary: string;
  zone?: string;
  kind?: string;
  keel?: KeelPayload;
}

export interface PatchItemInput {
  title?: string;
  summary?: string;
  keel?: KeelPayload;
}

/** Ledger kinds added by the core loop; they are not in `@keel/shared` yet. */
export const LOOP_EVENT_KINDS = ["run.queued", "run.progress", "run.cancelled", "artifact.added", "item.submitted", "item.reviewed"] as const;
export type LoopEventKind = (typeof LOOP_EVENT_KINDS)[number];

export const DEFAULT_TIMEOUT_MS = 3 * 60 * 60 * 1000;

/**
 * §12 says a member's subtask carries `needsApproval: true` but not where.
 * Read it from the payload root or from `payload.keel`, whichever the kernel chooses.
 */
export function needsApproval(item: Pick<BoardItem, "payload">): boolean {
  const keel = item.payload.keel;
  return item.payload.needsApproval === true || (Boolean(keel) && typeof keel === "object" && (keel as Record<string, unknown>).needsApproval === true);
}

/** Submitted and waiting for the human. Legacy "done but not resolved" counts too: nobody approved it. */
export function awaitingReview(item: Pick<BoardItem, "status" | "ownerState">): boolean {
  return item.status === "active" && (item.ownerState === "reviewing" || item.ownerState === "done");
}
