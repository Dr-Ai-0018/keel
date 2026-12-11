import fs from "node:fs";
import type { AgentDescriptor, AutonomyConfig, BudgetLimits, WorktreeConfig } from "@keel/shared";

interface AgentsConfigFile {
  defaultTimeoutMs?: number;
  agents?: AgentDescriptor[];
  autonomy?: Partial<AutonomyConfig>;
  budget?: Partial<BudgetLimits>;
  worktree?: Partial<WorktreeConfig>;
}

export interface LoadedProjectConfig {
  agents: AgentDescriptor[];
  autonomy: AutonomyConfig;
  budget: BudgetLimits;
  worktree: WorktreeConfig;
}

export const DEFAULT_AUTONOMY_CONFIG: AutonomyConfig = {
  enabled: false,
  defaultSelfClaim: false,
  defaultReview: "human",
  autoApproveSubtasks: false,
  maxRejectionsBeforeEscalate: 2,
  swarmCooldownMs: 30_000,
  swarmReofferMs: 180_000,
  // Loose cap only: members may browse cards before claiming; this just prevents a hung offer.
  swarmOfferTimeoutMs: 600_000,
  secretaryBrainAgentId: "pi-secretary",
  secretaryBrainTimeoutMs: 60_000,
  conflictEscalation: ["human"],
  preReviewCheck: false,
  reviewerCostRank: [],
  // Off by default so runs stay deterministic; projects turn it on (e.g. 0.1) in keel.agents.json.
  reviewSpotCheckRate: 0,
  // H5 (2026-12-11): a second, fresh pi session fixed one of two hidden failures at no cost.
  selfCheckAdapters: ["pi-cli"],
  claimMode: "race",
  bidWindowMs: 60_000,
  maxOpenCardsPerMember: 0,
  memberProfileBrief: "",
};

/** Default review cost order by adapter (cheapest first), used when reviewerCostRank is empty. */
export const DEFAULT_REVIEWER_ADAPTER_COST: AgentDescriptor["adapter"][] = [
  "pi-cli",
  "dsh-cli",
  "codex-cli",
  "agy-cli",
  "claude-cli",
  "grok-cli",
];

export const DEFAULT_BUDGET_LIMITS: BudgetLimits = {
  maxTokens: null,
  maxCostUsd: null,
  maxRuns: null,
  maxWallMs: null,
};

export const DEFAULT_WORKTREE_CONFIG: WorktreeConfig = {
  enabled: true,
  baseDir: null,
  keepOnDone: false,
  targetBranch: null,
  commitMessageTemplate: "chore: {title}（keel {itemId}）",
};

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
    id: "pi-secretary",
    name: "Pi 秘书大脑",
    adapter: "pi-cli",
    role: "secretary",
    capabilities: ["coordination", "recommendation", "briefing"],
    status: "idle",
    extraArgs: [],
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
    extraArgs: ["--dangerously-skip-permissions"],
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
    extraArgs: ["--permission-mode", "danger-full-access"],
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

export function loadProjectConfig(
  configPath: string,
  fallbackTimeoutMs: number,
): LoadedProjectConfig {
  if (!fs.existsSync(configPath) || !fs.statSync(configPath).isFile()) {
    return {
      agents: DEFAULT_AGENTS.map((a) => ({
        ...a,
        defaultTimeoutMs: a.defaultTimeoutMs ?? fallbackTimeoutMs,
      })),
      autonomy: { ...DEFAULT_AUTONOMY_CONFIG },
      budget: { ...DEFAULT_BUDGET_LIMITS },
      worktree: { ...DEFAULT_WORKTREE_CONFIG },
    };
  }

  const raw = fs.readFileSync(configPath, "utf8");
  const parsed = JSON.parse(raw) as AgentsConfigFile;
  const list = Array.isArray(parsed.agents) && parsed.agents.length > 0 ? parsed.agents : DEFAULT_AGENTS;
  const baseTimeout = typeof parsed.defaultTimeoutMs === "number" ? parsed.defaultTimeoutMs : fallbackTimeoutMs;
  const agents = list.map((agent) => ({
    ...agent,
    status: "idle" as const,
    defaultTimeoutMs: agent.defaultTimeoutMs ?? baseTimeout,
  }));

  const autonomy: AutonomyConfig = {
    ...DEFAULT_AUTONOMY_CONFIG,
    ...(parsed.autonomy ?? {}),
    conflictEscalation: Array.isArray(parsed.autonomy?.conflictEscalation)
      ? [...parsed.autonomy.conflictEscalation]
      : [...DEFAULT_AUTONOMY_CONFIG.conflictEscalation],
  };
  const budget: BudgetLimits = {
    ...DEFAULT_BUDGET_LIMITS,
    ...(parsed.budget ?? {}),
  };
  const worktree: WorktreeConfig = {
    ...DEFAULT_WORKTREE_CONFIG,
    ...(parsed.worktree ?? {}),
  };

  return { agents, autonomy, budget, worktree };
}

export function loadAgentsConfig(
  configPath: string,
  fallbackTimeoutMs: number,
): AgentDescriptor[] {
  return loadProjectConfig(configPath, fallbackTimeoutMs).agents;
}
