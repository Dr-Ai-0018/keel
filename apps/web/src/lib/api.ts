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
    /** The kernel's machine-readable reason, e.g. `ROUTE_NOT_FOUND`, `ITEM_NOT_FOUND` (P1 and later). */
    readonly code: string | null = null,
  ) {
    super(message);
  }

  /**
   * The kernel does not have this route (older build): degrade, don't crash.
   * Since P1 only the router's fallback answers 404, with `code: "ROUTE_NOT_FOUND"`; a missing card,
   * run or member is a 400 with `*_NOT_FOUND` and is an ordinary error. Builds from before P1 sent no
   * code, so there the router's message ("Not found: METHOD /path") is the tell.
   */
  get unsupported(): boolean {
    if (this.status === 405 || this.status === 501) return true;
    if (this.status !== 404) return false;
    return this.code ? this.code === "ROUTE_NOT_FOUND" : /^Not found: [A-Z]+ \//.test(this.message);
  }
}

export const UNSUPPORTED_HINT = "内核尚未支持";

/** Kernel reasons whose English message a person should not have to read. */
const CODE_TEXT: Record<string, string> = {
  ITEM_NOT_FOUND: "这张卡在内核里找不到了，可能已被替代或删除，刷新一下看看",
  RUN_NOT_FOUND: "这次运行在内核里找不到了",
  AGENT_NOT_FOUND: "内核里没有这名成员，检查 keel.agents.json",
  // 409s from review: the page was behind the kernel (another tab, or the card moved on meanwhile).
  ITEM_NOT_REVIEWING: "这张卡现在不在待复核，可能已经被处理或又跑起来了，看一眼最新状态再说",
  ITEM_NO_OWNER: "这张卡没有持有人，打回没人接，请重新派活",
  ITEM_ALREADY_RESOLVED: "这张卡已经完成了",
  SLICE_ALREADY_OWNED: "这张卡已经被别的成员认领，先让它放下再派",
  RUN_NOT_CANCELLABLE: "这次运行已经结束，不用再取消",
  INVALID_KEEL_NODE: "龙骨结构字段有误",
  INVALID_KEEL_KIND: "请选择里程碑或任务",
  INVALID_KEEL_LANE: "请选择主线、支线或试验",
  KEEL_PARENT_NOT_FOUND: "父卡找不到了，刷新后再选",
  KEEL_PARENT_CYCLE: "这会让卡片的父子关系成环，请换一张父卡",
  KEEL_MERGE_TARGET_NOT_FOUND: "汇回目标找不到了，刷新后再选",
  // M6a / M6b
  BUDGET_EXHAUSTED: "预算已经用完，内核不再派新活。到顶栏「自治与预算」里调高上限或重新计数后再派",
  WORKTREE_CONFLICT: "工作副本合回主分支时冲突了，卡片已标为受阻；冲突文件和对应的分歧在抽屉的「工作副本」里",
};

/** Turn any thrown value into a line a person can read; unsupported routes get the same short hint everywhere. */
export function errorText(err: unknown, fallback: string, unsupported = "这个操作要等内核闭环（P1）上线"): string {
  if (err instanceof ApiError && err.unsupported) return `${UNSUPPORTED_HINT}：${unsupported}`;
  if (err instanceof ApiError && err.code && CODE_TEXT[err.code]) return CODE_TEXT[err.code]!;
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
    throw new ApiError("连不上内核，请确认 pnpm dev:kernel 或 pnpm dev:demo 正在运行", 0);
  }
  const data = (await response.json().catch(() => ({}))) as T & { error?: string; code?: string };
  if (!response.ok) {
    throw new ApiError(data.error ?? `请求失败（${response.status}）`, response.status, typeof data.code === "string" ? data.code : null);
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
  /**
   * Today the kernel answers when the run is over (`{ result }`); after P1 it answers at once with
   * `202 { runId, queued }` (§12). Both shapes are accepted.
   */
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

  /* ───── core loop (§12) ───── */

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
  review: (itemId: string, verdict: ReviewVerdict, comment?: string) =>
    request<ReviewResult>(`/api/items/${id(itemId)}/review`, { method: "POST", json: { verdict, comment } }),
  approveSubtask: (itemId: string) =>
    request<{ item: BoardItem }>(`/api/items/${id(itemId)}/approve-subtask`, { method: "POST", json: {} }).then((r) => r.item),

  /* ───── M6a autonomy / M6b worktree (docs/plans/keel-m6-autonomy-exp.md §8) ───── */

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
