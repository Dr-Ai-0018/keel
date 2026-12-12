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

export const UNSUPPORTED_HINT = "暂不可用";

/** Kernel reasons whose English message a person should not have to read. */
const CODE_TEXT: Record<string, string> = {
  ITEM_NOT_FOUND: "任务不存在或已被替代，请刷新后重试",
  RUN_NOT_FOUND: "运行记录不存在",
  AGENT_NOT_FOUND: "成员未配置，请检查成员设置",
  // 409s from review: the page was behind the kernel (another tab, or the card moved on meanwhile).
  ITEM_NOT_REVIEWING: "任务不在待审核状态，请刷新后查看最新状态",
  ITEM_NO_OWNER: "任务没有负责人，请重新分配",
  ITEM_ALREADY_RESOLVED: "任务已完成",
  SLICE_ALREADY_OWNED: "任务已由其他成员认领，请释放后重新分配",
  RUN_NOT_CANCELLABLE: "运行已结束，无法取消",
  INVALID_KEEL_NODE: "任务结构字段有误",
  INVALID_KEEL_KIND: "请选择里程碑或任务",
  INVALID_KEEL_LANE: "请选择主线、支线或试验",
  KEEL_PARENT_NOT_FOUND: "上级任务不存在，请刷新后重新选择",
  KEEL_PARENT_CYCLE: "任务层级存在循环，请选择其他上级任务",
  KEEL_MERGE_TARGET_NOT_FOUND: "合并目标不存在，请刷新后重新选择",

  BUDGET_EXHAUSTED: "预算已耗尽。请在「自治与预算」中调高上限或重新计数后分配任务",
  WORKTREE_CONFLICT: "工作副本合并到主分支时发生冲突。请在任务详情的「工作副本」中查看冲突文件并处理分歧",
};

/** Turn any thrown value into a line a person can read; unsupported routes get the same short hint everywhere. */
export function errorText(err: unknown, fallback: string): string {
  if (err instanceof ApiError && err.unsupported) return "当前连接不支持此操作";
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
    throw new ApiError("连接失败，请确认项目服务已启动后重试", 0);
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
