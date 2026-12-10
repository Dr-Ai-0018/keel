/**
 * Core-loop wire types (docs/plans/keel-core-loop.md §12, "定稿对齐").
 *
 * The kernel's own versions now live in `@keel/shared`. Where the two are identical the shared one is
 * used; the web keeps its own `RunSummary` / `RunDetail` / `RunProgressEntry` because they stay lenient
 * about fields an older kernel does not send (`purpose`, `sessionId`, `seq`, `submitted`).
 */
import type { ArtifactKind, BoardItem, ItemAutonomy, KeelPayload, LedgerEvent, ReviewVerdict, RunPurpose, RunResultBlock, RunState, RunUsage } from "@keel/shared";

export type { ArtifactKind, ReviewVerdict, RunPurpose, RunState };

/** A run that is still going (or waiting to). */
export const LIVE_RUN_STATES: readonly RunState[] = ["queued", "running"];

/** Shared `RunSummary`, minus the guarantees an older kernel cannot give. */
export interface RunSummary {
  runId: string;
  agentId: string;
  itemId: string | null;
  /** M6a: what the run was for. Missing on kernels before M6a, which only ran tasks. */
  purpose?: RunPurpose;
  state: RunState;
  startedAt: string | null;
  finishedAt?: string | null;
  durationMs: number | null;
  /** Truncated output, or the member's submit summary. */
  summary: string | null;
  error?: string | null;
  submitted?: boolean;
  /** Token use as the member's CLI reported it; null / missing when it reported none (or older kernel). */
  usage?: RunUsage | null;
}

/** The ```keel-result {...}``` block the kernel parses off the end of the output (§4.3). */
export type ResultBlock = RunResultBlock;

export interface RunProgressEntry {
  seq?: number;
  at: string;
  text: string;
}

/**
 * Full output and the result block (§12). Since P1 (§13 item 6) the kernel also returns the run's
 * progress lines and artifact cards; when they are missing (older build) the web rebuilds them from
 * `run.progress` events and artifact cards carrying `payload.runId`, which only covers the event window.
 */
export interface RunDetail extends RunSummary {
  output: string;
  resultBlock: ResultBlock | null;
  progress?: RunProgressEntry[];
  artifacts?: BoardItem[];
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
  /** M6a: goes into `payload.autonomy`. */
  autonomy?: ItemAutonomy;
}

export interface PatchItemInput {
  title?: string;
  summary?: string;
  keel?: KeelPayload;
  /** Shallow-merged into the card's payload by the kernel. */
  payload?: Record<string, unknown>;
}

/** Ledger kinds added by the core loop and M6a; the stream sends each under its own name. */
export const LOOP_EVENT_KINDS = [
  "run.queued",
  "run.progress",
  "run.cancelled",
  "artifact.added",
  "item.submitted",
  "item.reviewed",
  "secretary.recommended",
  "review.requested",
  "swarm.offered",
  "claim.contested",
  "budget.exhausted",
  "worktree.created",
  "worktree.merged",
  "worktree.conflict",
  "worktree.removed",
] as const satisfies readonly LedgerEvent["kind"][];
export type LoopEventKind = (typeof LOOP_EVENT_KINDS)[number];

export const DEFAULT_TIMEOUT_MS = 3 * 60 * 60 * 1000;

/** A member's subtask waits for the human before anyone may claim it (Q2). Approval sets it to false. */
export function needsApproval(item: Pick<BoardItem, "payload">): boolean {
  return item.payload.needsApproval === true;
}

export interface ReviewNote {
  verdict: ReviewVerdict;
  comment: string;
  by?: string;
  at?: string;
}

/** The kernel keeps the last review on the card (`payload.lastReview`). */
export function lastReview(item: Pick<BoardItem, "payload">): ReviewNote | null {
  const raw = item.payload.lastReview as Partial<ReviewNote> | undefined;
  if (!raw || typeof raw !== "object" || (raw.verdict !== "approve" && raw.verdict !== "changes")) return null;
  return { verdict: raw.verdict, comment: typeof raw.comment === "string" ? raw.comment : "", by: raw.by, at: raw.at };
}

function tokens(n: number): string {
  return n >= 10_000 ? `${(n / 10_000).toFixed(1)} 万` : n.toLocaleString("zh-CN");
}

function usd(n: number): string {
  return `$${n.toFixed(n < 0.01 ? 4 : 2)}`;
}

/**
 * The usage fields as reported, one label each. The CLIs count differently (Claude's input excludes
 * cache reads, Codex's includes them), so nothing is summed here.
 */
export function usageParts(usage: RunUsage | null | undefined): string[] {
  if (!usage) return [];
  const parts: string[] = [];
  if (usage.inputTokens != null) parts.push(`输入 ${tokens(usage.inputTokens)}`);
  if (usage.cachedInputTokens) parts.push(`缓存读 ${tokens(usage.cachedInputTokens)}`);
  if (usage.cacheCreationTokens) parts.push(`缓存写 ${tokens(usage.cacheCreationTokens)}`);
  if (usage.outputTokens != null) parts.push(`输出 ${tokens(usage.outputTokens)}`);
  if (usage.totalCostUsd != null) parts.push(`费用 ${usd(usage.totalCostUsd)}`);
  return parts;
}

/** Short tag for the run row: the cost when known, else the output tokens. */
export function usageTag(usage: RunUsage | null | undefined): string | null {
  if (!usage) return null;
  if (usage.totalCostUsd != null) return usd(usage.totalCostUsd);
  if (usage.outputTokens != null) return `出 ${tokens(usage.outputTokens)} token`;
  return null;
}

/** Artifact cards point at their run through `payload.runId`. */
export function artifactRunId(item: Pick<BoardItem, "payload">): string | null {
  return typeof item.payload.runId === "string" ? item.payload.runId : null;
}

/** Submitted and waiting for the human. Legacy "done but not resolved" counts too: nobody approved it. */
export function awaitingReview(item: Pick<BoardItem, "status" | "ownerState">): boolean {
  return item.status === "active" && (item.ownerState === "reviewing" || item.ownerState === "done");
}
