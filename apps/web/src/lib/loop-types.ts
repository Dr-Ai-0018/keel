import { t, formatCost, formatTokens } from "./i18n";
import type { ArtifactKind, BoardItem, ItemAutonomy, KeelPayload, LedgerEvent, ReviewVerdict, RunEffort, RunPurpose, RunResultBlock, RunState, RunUsage } from "@keel/shared";

export type { ArtifactKind, ReviewVerdict, RunPurpose, RunState };

/** A run that is still going (or waiting to). */
export const LIVE_RUN_STATES: readonly RunState[] = ["queued", "running"];

/** Shared `RunSummary`, minus the guarantees an older kernel cannot give. */
export interface RunSummary {
  runId: string;
  agentId: string;
  itemId: string | null;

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
  /** Thinking depth this run was asked for; null / missing = the member's usual setting. */
  effort?: RunEffort | null;
  /** Set when the member's tool cannot change its depth. */
  effortNote?: string | null;
}

export type ResultBlock = RunResultBlock;

export interface RunProgressEntry {
  seq?: number;
  at: string;
  text: string;
}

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
  critical?: boolean;
  allowedPaths?: string[];
  autonomy?: ItemAutonomy;
}

export interface PatchItemInput {
  title?: string;
  summary?: string;
  keel?: KeelPayload;
  /** Shallow-merged into the card's payload by the kernel. */
  payload?: Record<string, unknown>;
}

export const LOOP_EVENT_KINDS = [
  "run.queued",
  "run.progress",
  "run.cancelled",
  "artifact.added",
  "item.submitted",
  "item.reviewed",
  "secretary.recommended",
  "review.requested",
  "task.escalated",
  "task.escalation_waiting",
  "swarm.offered",
  "claim.contested",
  "budget.exhausted",
  "worktree.created",
  "worktree.merged",
  "worktree.conflict",
  "worktree.removed",
] as const satisfies readonly LedgerEvent["kind"][];
export type LoopEventKind = (typeof LOOP_EVENT_KINDS)[number];

export function escalationComment(summary: string): string | undefined {
  const comment = /最新意见：(.*)）/.exec(summary)?.[1];
  return comment === "无补充说明" ? "" : comment;
}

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

/**
 * The usage fields as reported, one label each. The CLIs count differently (Claude's input excludes
 * cache reads, Codex's includes them), so nothing is summed here.
 */
export function usageParts(usage: RunUsage | null | undefined): string[] {
  if (!usage) return [];
  const parts: string[] = [];
  if (usage.inputTokens != null) parts.push(t("loop-types.input", { value1: formatTokens(usage.inputTokens) }));
  if (usage.cachedInputTokens) parts.push(t("loop-types.cacheRead", { value1: formatTokens(usage.cachedInputTokens) }));
  if (usage.cacheCreationTokens) parts.push(t("loop-types.cacheWrite", { value1: formatTokens(usage.cacheCreationTokens) }));
  if (usage.outputTokens != null) parts.push(t("loop-types.output", { value1: formatTokens(usage.outputTokens) }));
  if (usage.totalCostUsd != null) parts.push(t("loop-types.cost", { value1: formatCost(usage.totalCostUsd) }));
  return parts;
}

/** Short tag for the run row: the cost when known, else the output tokens. */
export function usageTag(usage: RunUsage | null | undefined): string | null {
  if (!usage) return null;
  if (usage.totalCostUsd != null) return formatCost(usage.totalCostUsd);
  if (usage.outputTokens != null) return t("loop-types.outputTokens", { value1: formatTokens(usage.outputTokens) });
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
