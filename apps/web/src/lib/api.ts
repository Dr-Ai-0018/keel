import type {
  AgentDescriptor,
  BoardItem,
  LedgerEvent,
  RunResult,
  SecretaryBriefing,
  SovereignDecisionInput,
} from "@keel/shared";

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

async function request<T>(path: string, init?: RequestInit & { json?: unknown }): Promise<T> {
  const { json, ...rest } = init ?? {};
  let response: Response;
  try {
    response = await fetch(path, {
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
    request<{ briefing: SecretaryBriefing }>(`/api/briefings/${encodeURIComponent(briefingId)}/ack`, {
      method: "POST",
      json: { actor: "human-owner", note },
    }),
  invoke: (agentId: string, prompt: string, sliceId?: string) =>
    request<{ result: RunResult }>(`/api/agents/${encodeURIComponent(agentId)}/invoke`, {
      method: "POST",
      json: { prompt, sliceId },
    }).then((r) => r.result),
  mail: (to: string, subject: string, body: string, refItemId?: string) =>
    request<{ event: LedgerEvent }>("/api/mail", {
      method: "POST",
      json: { from: "human-owner", to, subject, body, refItemId },
    }).then((r) => r.event),
};
