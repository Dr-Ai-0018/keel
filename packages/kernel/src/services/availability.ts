import type { AgentDescriptor, EnvironmentIssue } from "@keel/shared";

export const cooldownMs = 60_000;
export const repeatWindowMs = 5 * cooldownMs;

export function environmentIssue(error: unknown): EnvironmentIssue | undefined {
  const text = error instanceof Error ? error.message : String(error);
  if (/\b(?:api[_ -]?key|[A-Z_]+_API_KEY)\b|missing credentials|缺少密钥/i.test(text)) return "key";
  if (/not (?:logged|signed) in|(?:login|sign[ -]?in|authentication|authorization) (?:required|failed)|please (?:log in|sign in|run .*login)|unauthorized|\b401\b|invalid (?:credentials|token)|token (?:has )?expired|未登录|登录失效/i.test(text)) return "login";
  if (/spawn .*ENOENT|command not found|(?:command|executable) .*not found|unable to locate .*executable|not recognized as .*command|不是内部或外部命令/i.test(text)) return "command";
  if (/\b(?:408|504|ETIMEDOUT)\b|(?:server|model|request|response|gateway|upstream|network|connection).*tim(?:ed? out|eout)|tim(?:ed? out|eout).*?(?:server|model|response|upstream)|服务端超时/i.test(text)) return "timeout";
  if (/internal[ _-](?:server[ _-])?error|(?:^|http\s*|status[:= ]+|error[:= ]+)(?:500|502|503)\b|bad gateway|service unavailable|服务器内部错误/i.test(text)) return "server";
}

export function recoveryStep(agent: AgentDescriptor, issue: EnvironmentIssue): string {
  const tool = agent.adapter.replace(/-cli$/, "");
  switch (issue) {
    case "login": return `请在终端打开 ${tool} 并登录，然后重试。`;
    case "key": return `请在启动内核的环境中配置 ${tool} 的 API 密钥，重启内核后重试。`;
    case "command": return `请安装 ${tool} 并确认终端能找到该命令，然后重试。`;
    case "timeout": return "服务响应超时，请检查网络和服务状态后重试。";
    case "server": return "服务端出错，请检查服务状态，恢复后再重试。";
  }
}
