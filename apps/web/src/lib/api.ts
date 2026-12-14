import { t, localized } from "./i18n";
import type {
  AgentDescriptor,
  AutonomyConfig,
  BoardItem,
  BudgetLimits,
  BudgetSnapshot,
  LedgerEvent,
  KeelNodeMeta,
  RecommendResult,
  RunResult,
  SecretaryBriefing,
  SovereignDecisionInput,
  WorktreeConfig,
} from "@keel/shared";
import type {
  AssignInput,
  AssignResult,
  CreateItemInput,
  PatchItemInput,
  ReviewResult,
  ReviewVerdict,
  RunDetail,
  RunSummary,
} from "./loop-types";
import { transportFetch } from "./transport";

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,

    readonly code: string | null = null,
  ) {
    super(message);
  }

  get unsupported(): boolean {
    if (this.status === 405 || this.status === 501) return true;
    if (this.status !== 404) return false;
    return this.code ? this.code === "ROUTE_NOT_FOUND" : /^Not found: [A-Z]+ \//.test(this.message);
  }
}

/** Kernel reasons whose English message a person should not have to read. */
const CODE_TEXT: Record<string, string> = localized(() => ({
  ITEM_NOT_FOUND: t("api.taskNotFoundOrSupersededRefreshAndTry"),
  RUN_NOT_FOUND: t("api.runNotFound"),
  AGENT_NOT_FOUND: t("api.memberIsNotConfiguredCheckMemberSettings"),
  // 409s from review: the page was behind the kernel (another tab, or the card moved on meanwhile).
  ITEM_NOT_REVIEWING: t("api.thisTaskIsNotPendingReviewRefreshTo"),
  ITEM_NO_OWNER: t("api.thisTaskHasNoAssigneeAssignItAgain"),
  ITEM_ALREADY_RESOLVED: t("api.taskCompleted"),
  SLICE_ALREADY_OWNED: t("api.anotherMemberHasClaimedThisTaskReleaseIt"),
  RUN_NOT_CANCELLABLE: t("api.thisRunHasEndedAndCannotBeCancelled"),
  INVALID_KEEL_NODE: t("api.invalidTaskStructure"),
  INVALID_KEEL_KIND: t("api.selectAMilestoneOrTask"),
  INVALID_KEEL_LANE: t("api.selectMainBranchOrExperiment"),
  KEEL_PARENT_NOT_FOUND: t("api.parentTaskNotFoundRefreshAndSelectAgain"),
  KEEL_PARENT_CYCLE: t("api.thisParentWouldCreateACycleChooseAnother"),
  KEEL_MERGE_TARGET_NOT_FOUND: t("api.mergeTargetNotFoundRefreshAndSelectAgain"),

  BUDGET_EXHAUSTED: t("api.budgetExhaustedRaiseTheLimitOrResetUsage"),
  WORKTREE_CONFLICT: t("api.theWorkingCopyCouldNotMergeIntoThe"),
  WORKTREE_MERGE_BLOCKED: t("api.mergeBlockedByMainCheckout"),
  AGENT_RETIRED: t("api.memberRemovedFromConfig"),
  HUMAN_TOKEN_REQUIRED: t("api.kernelDidNotRecognizeYou"),
  FILE_NOT_CHANGED: t("api.fileNoLongerChanged"),
  WORKTREE_MISSING: t("api.worktreeGone"),
}));

/** Turn any thrown value into a line a person can read; unsupported routes get the same short hint everywhere. */
export function errorText(err: unknown, fallback: string): string {
  if (err instanceof ApiError && err.unsupported) return t("api.thisConnectionDoesNotSupportThisAction");
  if (err instanceof ApiError) {
    // Kernel reasons already written for people (Chinese) pass through; internal English ones never reach the page.
    if (/[\u4e00-\u9fff]/.test(err.message)) return err.message;
    return (err.code && CODE_TEXT[err.code]) || fallback;
  }
  return err instanceof Error ? err.message : fallback;
}

async function request<T>(path: string, init?: RequestInit & { json?: unknown }): Promise<T> {
  const { json, ...rest } = init ?? {};
  let response: Response;
  try {
    response = await transportFetch(path, {
      ...rest,
      headers: json === undefined ? rest.headers : { "Content-Type": "application/json", ...rest.headers },
      body: json === undefined ? rest.body : JSON.stringify(json),
    });
  } catch {
    throw new ApiError(t("api.connectionFailedCheckThatTheProjectServerIs"), 0);
  }
  const data = (await response.json().catch(() => ({}))) as T & { error?: string; code?: string };
  if (!response.ok) {
    throw new ApiError(data.error ?? t("api.requestFailed", { value1: response.status }), response.status, typeof data.code === "string" ? data.code : null);
  }
  return data;
}

const id = encodeURIComponent;

function query(params: Record<string, string | number | undefined>): string {
  const q = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) if (value !== undefined && value !== "") q.set(key, String(value));
  const s = q.toString();
  return s ? `?${s}` : "";
}

export const api = {
  health: () => request<{ demo?: boolean }>("/api/health"),
  setIntent: (title: string, summary: string, payload?: Record<string, unknown>) =>
    request<{ item: BoardItem }>("/api/intent", { method: "POST", json: { title, summary, payload } }),
  agents: () => request<{ agents: AgentDescriptor[] }>("/api/agents").then((r) => r.agents),
  board: () => request<{ items: BoardItem[] }>("/api/board").then((r) => r.items),
  async keel(): Promise<KeelNodeMeta[] | null> {
    try {
      return (await request<{ nodes: KeelNodeMeta[] }>("/api/keel")).nodes;
    } catch (err) {
      if (err instanceof ApiError && err.status === 404 && err.unsupported) return null;
      throw err;
    }
  },
  briefings: () => request<{ briefings: SecretaryBriefing[] }>("/api/briefings").then((r) => r.briefings),
  events: (afterSeq: number, limit = 500) =>
    request<{ events: LedgerEvent[] }>(`/api/events?afterSeq=${afterSeq}&limit=${limit}`).then((r) => r.events),
  decide: (input: SovereignDecisionInput) =>
    request<{ divergence: BoardItem; experimentTask: BoardItem | null }>("/api/sovereign/decide", {
      method: "POST",
      json: { actor: "human-owner", ...input },
    }),
  acknowledge: (briefingId: string, note = "") =>
    request<{ briefing: SecretaryBriefing }>(`/api/briefings/${id(briefingId)}/ack`, {
      method: "POST",
      json: { actor: "human-owner", note },
    }),

  invoke: (agentId: string, prompt: string, sliceId?: string) =>
    request<{ result?: RunResult; runId?: string; queued?: boolean }>(`/api/agents/${id(agentId)}/invoke`, {
      method: "POST",
      json: { prompt, sliceId },
    }).then((r): { kind: "done"; result: RunResult } | { kind: "started"; runId: string; queued: boolean } =>
      r.result ? { kind: "done", result: r.result } : { kind: "started", runId: String(r.runId ?? ""), queued: Boolean(r.queued) },
    ),
  mail: (to: string, subject: string, body: string, refItemId?: string) =>
    request<{ event: LedgerEvent }>("/api/mail", {
      method: "POST",
      json: { from: "human-owner", to, subject, body, refItemId },
    }).then((r) => r.event),

  /** Existing route; `keel` goes into `payload.keel`. */
  createItem: (input: CreateItemInput) =>
    request<{ item: BoardItem }>("/api/board/items", {
      method: "POST",
      json: {
        zone: input.zone ?? "tasks",
        kind: input.kind ?? "task",
        title: input.title,
        summary: input.summary,
        author: "human-owner",
        payload: {
          ...(input.keel && Object.keys(input.keel).length > 0 ? { keel: input.keel } : {}),
          ...(input.critical ? { critical: true } : {}),
          ...(input.allowedPaths?.length ? { allowedPaths: input.allowedPaths } : {}),
          ...(input.autonomy && Object.keys(input.autonomy).length > 0 ? { autonomy: input.autonomy } : {}),
        },
      },
    }).then((r) => r.item),
  patchItem: (itemId: string, input: PatchItemInput) =>
    request<{ item: BoardItem }>(`/api/items/${id(itemId)}`, { method: "PATCH", json: input }).then((r) => r.item),
  assign: (itemId: string, input: AssignInput) =>
    request<AssignResult>(`/api/items/${id(itemId)}/assign`, { method: "POST", json: input }),
  cancelRun: (runId: string) =>
    request<{ run: RunSummary; item: BoardItem }>(`/api/runs/${id(runId)}/cancel`, { method: "POST", json: {} }),
  runs: (filter: { itemId?: string; agentId?: string; limit?: number } = {}) =>
    request<{ runs: RunSummary[] }>(`/api/runs${query(filter)}`).then((r) => r.runs),
  run: (runId: string) => request<{ run: RunDetail }>(`/api/runs/${id(runId)}`).then((r) => r.run),
  fileDiff: (itemId: string, path: string) =>
    request<{ path: string; diff: string }>(`/api/board/items/${id(itemId)}/files/diff${query({ path })}`),
  review: (itemId: string, verdict: ReviewVerdict, comment?: string, version?: number) =>
    request<ReviewResult>(`/api/items/${id(itemId)}/review`, { method: "POST", json: { verdict, comment, version } }),
  approveSubtask: (itemId: string) =>
    request<{ item: BoardItem }>(`/api/items/${id(itemId)}/approve-subtask`, { method: "POST", json: {} }).then((r) => r.item),

  autonomyConfig: () => request<{ autonomy: AutonomyConfig; worktree?: WorktreeConfig }>("/api/config/autonomy"),
  patchAutonomyConfig: (patch: { autonomy?: Partial<AutonomyConfig>; worktree?: Partial<WorktreeConfig> }) =>
    request<{ autonomy: AutonomyConfig; worktree?: WorktreeConfig }>("/api/config/autonomy", { method: "PATCH", json: patch }),
  budget: () => request<BudgetSnapshot>("/api/budget"),
  patchBudget: (patch: Partial<BudgetLimits> & { reset?: boolean }) => request<BudgetSnapshot>("/api/budget", { method: "PATCH", json: patch }),
  /** `mode: "rule"` skips the secretary brain (which may take tens of seconds). */
  recommend: (itemId: string, mode?: "rule") => request<RecommendResult>(`/api/items/${id(itemId)}/recommend${query({ mode })}`),
  /** As the human: hand the card to a member without starting a run (`self: false`). */
  claim: (itemId: string, agentId: string, opts: { reason?: string; self?: boolean } = {}) =>
    request<{ item: BoardItem; runId?: string }>(`/api/items/${id(itemId)}/claim`, { method: "POST", json: { agentId, ...opts } }),
  release: (itemId: string) =>
    request<{ item: BoardItem }>(`/api/items/${id(itemId)}/release`, { method: "POST", json: { actor: "human-owner", nextState: "idle" } }).then((r) => r.item),
};
