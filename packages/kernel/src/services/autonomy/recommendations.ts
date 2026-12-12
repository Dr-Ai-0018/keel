import type { AgentDescriptor, BoardItem, RecommendCandidate, RecommendResult } from "@keel/shared";
import { KernelError } from "../../infrastructure/errors.ts";
import { extractJsonFromText } from "./model-response.ts";
import type { AutonomyContext } from "./context.ts";

interface MemberStats {
  completedRuns: number;
  rejections: number;
  avgDurationMs: number;
}

function tokenizeKeywords(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9\u4e00-\u9fa5_-]+/)
    .filter((w) => w.length >= 2);
}

export class RecommendationService {
  private readonly context: AutonomyContext;

  constructor(context: AutonomyContext) {
    this.context = context;
  }

  collectMemberStats(agentId: string): MemberStats {
    const runRows = this.context.db
      .prepare(
        `SELECT status, duration_ms FROM runs
         WHERE agent_id = ? AND purpose = 'task'
         ORDER BY started_at DESC LIMIT 30`,
      )
      .all(agentId) as Array<{ status: string; duration_ms: number | null }>;
    const completed = runRows.filter((r) => r.status === "finished" || r.status === "done");
    const durations = completed
      .map((r) => r.duration_ms)
      .filter((d): d is number => typeof d === "number" && Number.isFinite(d));
    const avgDurationMs =
      durations.length > 0 ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length) : 0;

    const rejectRow = this.context.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM ledger_events
         WHERE kind = 'item.reviewed'
           AND json_extract(payload, '$.verdict') = 'changes'
           AND json_extract(payload, '$.previousOwner') = ?`,
      )
      .get(agentId) as { cnt: number } | undefined;

    return {
      completedRuns: completed.length,
      rejections: Number(rejectRow?.cnt ?? 0),
      avgDurationMs,
    };
  }

  private scoreByRules(item: BoardItem, members: AgentDescriptor[]): RecommendCandidate[] {
    const itemTokens = new Set(tokenizeKeywords(`${item.title} ${item.summary} ${item.kind}`));
    const scored = members.map((agent) => {
      const stats = this.collectMemberStats(agent.id);
      let score = 0.5;
      const reasons: string[] = [];

      const matchedCaps = agent.capabilities.filter((cap) => {
        const capTokens = tokenizeKeywords(cap);
        return capTokens.some((t) => itemTokens.has(t));
      });
      if (matchedCaps.length > 0) {
        score += Math.min(0.25, matchedCaps.length * 0.12);
        reasons.push(`匹配能力 ${matchedCaps.join("/")}`);
      }

      const queueLen = agent.queueLength ?? 0;
      if (agent.status === "idle" && queueLen === 0) {
        score += 0.2;
        reasons.push("当前空闲");
      } else {
        score -= Math.min(0.25, (queueLen + (agent.status === "running" ? 1 : 0)) * 0.1);
        reasons.push(`队列 ${queueLen}`);
      }

      if (stats.completedRuns > 0) {
        score += Math.min(0.1, stats.completedRuns * 0.02);
        reasons.push(`近期完成 ${stats.completedRuns} 次`);
      }
      if (stats.rejections > 0) {
        score -= Math.min(0.15, stats.rejections * 0.05);
        reasons.push(`返工 ${stats.rejections} 次`);
      }

      const clamped = Number(Math.max(0.05, Math.min(0.99, score)).toFixed(2));
      return {
        agentId: agent.id,
        score: clamped,
        reason: reasons.length > 0 ? reasons.join("，") : "规则默认排序",
      };
    });

    return scored.sort((a, b) => b.score - a.score);
  }

  async recommendAssignees(
    itemId: string,
    options: { mode?: "llm" | "rule" } = {},
  ): Promise<RecommendResult> {
    const item = this.context.board.getItem(itemId);
    if (!item) {
      throw new KernelError(`Board item not found: ${itemId}`, 400, "ITEM_NOT_FOUND");
    }

    const members = this.context.runtime.listAgents().filter((a) => a.role === "member");
    const ruleCandidates = this.scoreByRules(item, members);
    const brainId = this.context.config.secretaryBrainAgentId;

    let result: RecommendResult = {
      itemId,
      source: "rule",
      brainAgentId: brainId,
      candidates: ruleCandidates,
    };

    const directAssignment = this.context.config.enabled && this.context.config.claimMode === "cascade" &&
      this.context.resolveItemAutonomy(item).selfClaim;
    if (!directAssignment && options.mode !== "rule" && brainId && members.length > 0) {
      const brainAgent = this.context.runtime.getAgent(brainId);
      if (!brainAgent) {
        result.fallbackReason = `Secretary brain agent not registered: ${brainId}`;
      } else {
        try {
          const memberBriefs = members.map((m) => ({
            agentId: m.id,
            name: m.name,
            adapter: m.adapter,
            capabilities: m.capabilities,
            status: m.status,
            queueLength: m.queueLength ?? 0,
            stats: this.collectMemberStats(m.id),
          }));
          const prompt = [
            "You are the Keel secretary brain. Rank the best candidate members to take on the task below.",
            "Return STRICT JSON ONLY (no markdown prose outside JSON) with shape:",
            '{"candidates":[{"agentId":"<id>","score":0.9,"reason":"<one short Chinese sentence>"}]}',
            "",
            `Task [${item.id}]: ${item.title}`,
            `Summary: ${item.summary}`,
            `Members: ${JSON.stringify(memberBriefs)}`,
          ].join("\n");

          const brainOutput = await this.context.runtime.invokeDirectForSecretary(
            brainAgent,
            prompt,
            this.context.config.secretaryBrainTimeoutMs,
            itemId,
          );
          const parsed = extractJsonFromText(brainOutput) as { candidates?: unknown };
          const validIds = new Set(members.map((m) => m.id));
          if (!Array.isArray(parsed?.candidates)) {
            throw new Error("Missing candidates array in secretary brain JSON");
          }

          const cleaned: RecommendCandidate[] = [];
          const seen = new Set<string>();
          for (const rawCand of parsed.candidates) {
            if (!rawCand || typeof rawCand !== "object") continue;
            const c = rawCand as Record<string, unknown>;
            const agentId = typeof c.agentId === "string" ? c.agentId.trim() : "";
            if (!validIds.has(agentId) || seen.has(agentId)) continue;
            seen.add(agentId);
            const rawScore = typeof c.score === "number" && Number.isFinite(c.score) ? c.score : 0.5;
            const score = Number(Math.max(0, Math.min(1, rawScore)).toFixed(2));
            const reason =
              typeof c.reason === "string" && c.reason.trim().length > 0
                ? c.reason.trim().slice(0, 140)
                : "调度助手推荐";
            cleaned.push({ agentId, score, reason });
          }

          if (cleaned.length === 0) {
            throw new Error("Secretary brain returned no valid member agentIds");
          }
          // Append any unmentioned members from rule fallback
          for (const fallbackCand of ruleCandidates) {
            if (!seen.has(fallbackCand.agentId)) {
              cleaned.push({ ...fallbackCand, score: Math.min(fallbackCand.score, 0.3) });
            }
          }
          cleaned.sort((a, b) => b.score - a.score);
          result = {
            itemId,
            source: "llm",
            brainAgentId: brainId,
            candidates: cleaned,
          };
        } catch (err) {
          result = {
            itemId,
            source: "rule",
            brainAgentId: brainId,
            fallbackReason: err instanceof Error ? err.message : String(err),
            candidates: ruleCandidates,
          };
        }
      }
    }

    this.context.board.appendEvent(
      "tianqing-secretary",
      "secretary.recommended",
      {
        itemId: result.itemId,
        source: result.source,
        brainAgentId: result.brainAgentId,
        ...(result.fallbackReason ? { fallbackReason: result.fallbackReason } : {}),
        candidates: result.candidates,
      },
      itemId,
    );

    return result;
  }
}
