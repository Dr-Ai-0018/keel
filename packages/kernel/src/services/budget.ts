import type { DatabaseSync } from "node:sqlite";
import type { BudgetLimits, BudgetSnapshot, BudgetUsage, RunUsage } from "@keel/shared";
import { DEFAULT_BUDGET_LIMITS } from "../config/agents.ts";
import { KernelError } from "../infrastructure/errors.ts";
import type { BlackboardService } from "./blackboard.ts";

export class BudgetService {
  private readonly db: DatabaseSync;
  private readonly board: BlackboardService;
  private limits: BudgetLimits;
  private startedAt: string;
  private startedAtMs: number;
  private wallStartedAtMs: number;
  private exhaustedNotified = false;

  constructor(db: DatabaseSync, board: BlackboardService, limits: Partial<BudgetLimits> = {}) {
    this.db = db;
    this.board = board;
    this.limits = { ...DEFAULT_BUDGET_LIMITS, ...limits };
    this.startedAtMs = Date.now();
    this.wallStartedAtMs = this.startedAtMs;
    this.startedAt = new Date(this.startedAtMs).toISOString();
  }

  getLimits(): BudgetLimits {
    return { ...this.limits };
  }

  updateLimits(patch: Partial<BudgetLimits> & { reset?: boolean }): BudgetSnapshot {
    const { reset, ...limitPatch } = patch;
    const now = Date.now();
    this.limits = { ...this.limits, ...limitPatch };
    if (reset) {
      this.startedAtMs = now;
      this.wallStartedAtMs = now;
      this.startedAt = new Date(this.startedAtMs).toISOString();
    } else if (typeof limitPatch.maxWallMs === "number") {
      // Start counting wall time from the moment the wall-clock limit is configured.
      this.wallStartedAtMs = now;
    }
    const snap = this.getSnapshot();
    if (!snap.exhausted) {
      this.exhaustedNotified = false;
    }
    return snap;
  }

  getUsed(): BudgetUsage {
    const rows = this.db
      .prepare(`SELECT usage_json FROM runs WHERE started_at >= ? AND purpose != 'recommend'`)
      .all(this.startedAt) as Array<{ usage_json: string | null }>;

    let tokens = 0;
    let costUsd = 0;
    for (const row of rows) {
      if (!row.usage_json) {
        continue;
      }
      try {
        const u = JSON.parse(row.usage_json) as RunUsage;
        tokens += (u.inputTokens ?? 0) + (u.outputTokens ?? 0) + (u.cacheCreationTokens ?? 0);
        costUsd += u.totalCostUsd ?? 0;
      } catch {
        // ignore malformed usage json
      }
    }

    return {
      tokens,
      costUsd: Number(costUsd.toFixed(6)),
      runs: rows.length,
      wallMs: Math.max(0, Date.now() - this.wallStartedAtMs),
    };
  }

  getSnapshot(): BudgetSnapshot {
    const used = this.getUsed();
    let exhaustedReason: string | null = null;

    if (typeof this.limits.maxTokens === "number" && used.tokens >= this.limits.maxTokens) {
      exhaustedReason = `Token budget exhausted (${used.tokens} / ${this.limits.maxTokens})`;
    } else if (typeof this.limits.maxCostUsd === "number" && used.costUsd >= this.limits.maxCostUsd) {
      exhaustedReason = `Cost budget exhausted ($${used.costUsd.toFixed(4)} / $${this.limits.maxCostUsd.toFixed(4)})`;
    } else if (typeof this.limits.maxRuns === "number" && used.runs >= this.limits.maxRuns) {
      exhaustedReason = `Run count budget exhausted (${used.runs} / ${this.limits.maxRuns})`;
    } else if (typeof this.limits.maxWallMs === "number" && used.wallMs >= this.limits.maxWallMs) {
      exhaustedReason = `Wall time budget exhausted (${used.wallMs}ms / ${this.limits.maxWallMs}ms)`;
    }

    return {
      limits: this.getLimits(),
      used,
      exhausted: exhaustedReason !== null,
      exhaustedReason,
      startedAt: this.startedAt,
    };
  }

  isExhausted(): boolean {
    return this.getSnapshot().exhausted;
  }

  assertWithinBudget(): void {
    const snapshot = this.getSnapshot();
    if (!snapshot.exhausted) {
      return;
    }
    if (!this.exhaustedNotified) {
      this.exhaustedNotified = true;
      this.board.appendEvent(
        "tianqing-secretary",
        "budget.exhausted",
        {
          limits: snapshot.limits,
          used: snapshot.used,
          reason: snapshot.exhaustedReason,
        },
        null,
      );
    }
    throw new KernelError(snapshot.exhaustedReason ?? "Budget exhausted", 409, "BUDGET_EXHAUSTED");
  }
}
