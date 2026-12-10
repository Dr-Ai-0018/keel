import type {
  AgentDescriptor,
  BoardItem,
  LedgerEvent,
  RunResult,
  SecretaryBriefing,
  SovereignDecisionInput,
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
  ) {
    super(message);
  }

  /**
   * The kernel does not have this route yet (core loop still landing): degrade, don't crash.
   * A 404 alone is not enough, the kernel also answers 404 for a missing card; only its router's
   * fallback ("Not found: METHOD /path") means the route itself is missing.
   */
  get unsupported(): boolean {
    return (this.status === 404 && /^Not found: [A-Z]+ \//.test(this.message)) || this.status === 405 || this.status === 501;
  }
}

export const UNSUPPORTED_HINT = "内核尚未支持";

/** Turn any thrown value into a line a person can read; unsupported routes get the same short hint everywhere. */
export function errorText(err: unknown, fallback: string): string {
  if (err instanceof ApiError && err.unsupported) return `${UNSUPPORTED_HINT}：这个操作要等内核闭环（P1）上线`;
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
  const data = (await response.json().catch(() => ({}))) as T & { error?: string };
  if (!response.ok) {
    throw new ApiError(data.error ?? `请求失败（${response.status}）`, response.status);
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
  agents: () => request<{ agents: AgentDescriptor[] }>("/api/agents").then((r) => r.agents),
  board: () => request<{ items: BoardItem[] }>("/api/board").then((r) => r.items),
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
        payload: input.keel && Object.keys(input.keel).length > 0 ? { keel: input.keel } : {},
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
};
