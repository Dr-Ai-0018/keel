import type { AgentDescriptor, EnvironmentIssue } from "@keel/shared";
import type { AgentAdapter } from "./runtime.ts";

export const cooldownMs = 60_000;
export const repeatWindowMs = 5 * cooldownMs;

export class AdapterEnvironmentError extends Error {
  readonly issue: EnvironmentIssue;

  constructor(issue: EnvironmentIssue, cause: unknown) {
    super(issue, { cause });
    this.issue = issue;
  }
}

export async function invokeAdapter(adapter: AgentAdapter, ...args: Parameters<AgentAdapter["invoke"]>) {
  try {
    return await adapter.invoke(...args);
  } catch (error) {
    const issue = environmentIssue(error);
    if (issue) throw new AdapterEnvironmentError(issue, error);
    throw error;
  }
}

export function environmentIssue(error: unknown): EnvironmentIssue | undefined {
  const message = error instanceof Error ? error.message : String(error);
  const line = message.trim().split(/\r?\n/, 1)[0]!;
  const protocol = /^(?:Codex|Claude|agy|Grok|DSH|Pi) CLI protocol failure \(exit=(?:-?\d+|null)\):\s*(.*)$/i.exec(line);
  const text = (protocol?.[1] ?? line).replace(/^(?:api )?error:\s*/i, "");
  if (/^The ['"][^'"]+['"] model is not supported when using Codex with a ChatGPT account/i.test(text)) return "config";
  if (/^(?:MISSING_CREDENTIALS?\b|(?:no|missing|invalid) (?:[\w]+_)?api[_ -]?key\b|missing credentials?|缺少密钥)/i.test(text)) return "key";
  if (/^(?:failed to authenticate\b|not (?:logged|signed) in\b|(?:login|sign[ -]?in|authentication|authorization) (?:required|failed)|please (?:log in|sign in|run .*login)|unauthorized\b|invalid (?:credentials|token)|token (?:has )?expired|未登录|登录失效)/i.test(text)) return "login";
  if (!protocol && /^(?:spawn .+ ENOENT$|command not found$|unable to locate .*executable|refusing shell shim for )/i.test(text)) return "command";
  const status = /^(?:HTTP(?:\/\d(?:\.\d)?)?\s+|(?:unexpected )?status[:= ]+)(\d{3})\b/i.exec(text)?.[1]
    ?? /^(\d{3})(?=$|[: ]+?(?:unauthorized|too many requests|rate limit|internal server error|bad gateway|service unavailable|gateway timeout|request timeout)\b)/i.exec(text)?.[1];
  if (status === "401") return "login";
  if (status === "429" || /^(?:rate[ _-]?limit|too many requests)/i.test(text)) return "rateLimit";
  if (/^(?:(?:connect|getaddrinfo) )?(?:ECONNREFUSED|ENOTFOUND|EAI_AGAIN)\b/i.test(text)) return "network";
  if (protocol && /^(?:(?:read|write) )?ECONNRESET\b/i.test(text)) return "network";
  if (status === "408" || status === "504" || /^(?:(?:connect )?ETIMEDOUT\b|(?:server|model|request|response|gateway|upstream|network|connection) (?:timed? out|timeout)|timed? out waiting for (?:the )?(?:server|model|response|upstream)|服务端超时)/i.test(text)) return "timeout";
  if (status === "500" || status === "502" || status === "503" || /^(?:internal[ _-](?:server[ _-])?error|bad gateway|service unavailable|服务器内部错误)/i.test(text)) return "server";
}

export function recoveryStep(agent: AgentDescriptor, issue: EnvironmentIssue): string {
  const tool = agent.adapter.replace(/-cli$/, "");
  switch (issue) {
    case "login": return `请在终端打开 ${tool} 并登录，然后重试。`;
    case "key": return `请在启动内核的环境中配置 ${tool} 的 API 密钥，重启内核后重试。`;
    case "command": return `请安装 ${tool} 并确认终端能找到该命令，然后重试。`;
    case "config": return `请检查 ${tool} 的模型或启动方式，然后重试。`;
    case "rateLimit": return "请求过于频繁，请稍后重试。";
    case "network": return "无法连接服务，请检查网络和服务地址后重试。";
    case "timeout": return "服务响应超时，请检查网络和服务状态后重试。";
    case "server": return "服务端出错，请检查服务状态，恢复后再重试。";
  }
}
