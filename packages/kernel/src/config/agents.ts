import fs from "node:fs";
import type { AgentDescriptor } from "@keel/shared";

interface AgentsConfigFile {
  defaultTimeoutMs?: number;
  agents?: AgentDescriptor[];
}

export const DEFAULT_AGENTS: AgentDescriptor[] = [
  {
    id: "tianqing-secretary",
    name: "天晴小秘书",
    adapter: "mock",
    role: "secretary",
    capabilities: ["coordination", "briefing", "sovereign-handoff"],
    status: "idle",
  },
  {
    id: "codex-member",
    name: "Codex",
    adapter: "codex-cli",
    role: "member",
    capabilities: ["coding", "architecture", "cli-execution"],
    status: "idle",
    extraArgs: ["--dangerously-bypass-approvals-and-sandbox"],
  },
  {
    id: "claude-member",
    name: "Claude Code",
    adapter: "claude-cli",
    role: "member",
    capabilities: ["coding", "review", "frontend"],
    status: "idle",
    extraArgs: ["--dangerously-skip-permissions"],
  },
  {
    id: "agy-member",
    name: "Antigravity CLI",
    adapter: "agy-cli",
    role: "member",
    capabilities: ["research", "coding", "multimodal"],
    status: "idle",
    extraArgs: [],
  },
  {
    id: "grok-member",
    name: "Grok",
    adapter: "grok-cli",
    role: "member",
    capabilities: ["reasoning", "coding", "challenge"],
    status: "idle",
    extraArgs: [],
  },
  {
    id: "dsh-member",
    name: "DeepSeek DSH",
    adapter: "dsh-cli",
    role: "member",
    capabilities: ["reasoning", "coding", "analysis"],
    status: "idle",
    extraArgs: [],
  },
  {
    id: "pi-member",
    name: "Pi",
    adapter: "pi-cli",
    role: "member",
    capabilities: ["lightweight-coding", "scripting"],
    status: "idle",
    extraArgs: [],
  },
];

export function loadAgentsConfig(
  configPath: string,
  fallbackTimeoutMs: number,
): AgentDescriptor[] {
  if (!fs.existsSync(configPath) || !fs.statSync(configPath).isFile()) {
    return DEFAULT_AGENTS.map((a) => ({
      ...a,
      defaultTimeoutMs: a.defaultTimeoutMs ?? fallbackTimeoutMs,
    }));
  }

  const raw = fs.readFileSync(configPath, "utf8");
  const parsed = JSON.parse(raw) as AgentsConfigFile;
  const list = Array.isArray(parsed.agents) && parsed.agents.length > 0 ? parsed.agents : DEFAULT_AGENTS;
  const baseTimeout = typeof parsed.defaultTimeoutMs === "number" ? parsed.defaultTimeoutMs : fallbackTimeoutMs;
  return list.map((agent) => ({
    ...agent,
    status: "idle",
    defaultTimeoutMs: agent.defaultTimeoutMs ?? baseTimeout,
  }));
}
