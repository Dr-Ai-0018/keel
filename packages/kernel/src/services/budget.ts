import type { DatabaseSync } from "node:sqlite";
import type { BudgetLimits, BudgetSnapshot, BudgetUsage, RunUsage } from "@keel/shared";
import { DEFAULT_BUDGET_LIMITS } from "../config/agents.ts";
import { KernelError } from "../infrastructure/errors.ts";
import type { BlackboardService } from "./blackboard.ts";

function validateLimits(limits: BudgetLimits): BudgetLimits {
  for (const [key, value] of Object.entries(limits)) {
    if (value == null) continue;
    if (!Number.isFinite(value) || value < 0 || (key.startsWith("estimated") && !value)) {
      throw new KernelError(`Invalid budget setting: ${key}`, 400, "INVALID_BUDGET");
    }
  }
  return limits;
}

export class BudgetService {
  private readonly db: DatabaseSync;
  private readonly board: BlackboardService;
  private limits: BudgetLimits;
  private startedAt: string;
  private startedAtMs: number;
  private wallStartedAtMs: number;
  private exhaustedNotified = false;
  private cutoff: number;
  private carried: string[] = [];
  private readonly cancelling = new Set<string>();
  private readonly observed = new Map<string, RunUsage>();

  constructor(db: DatabaseSync, board: BlackboardService, limits: Partial<BudgetLimits> = {}) {
    this.db = db;
    this.board = board;
    this.limits = validateLimits({ ...DEFAULT_BUDGET_LIMITS, ...limits });
    this.cutoff = this.lastRow();
    this.startedAtMs = Date.now();
    this.wallStartedAtMs = this.startedAtMs;
    this.startedAt = new Date(this.startedAtMs).toISOString();
  }

  getLimits(): BudgetLimits {
    return { ...this.limits };
  }

  private lastRow(): number {
    return Number(this.db.prepare("SELECT coalesce(max(rowid), 0) AS last FROM runs").get()!.last);
  }

  markCancelling(runId: string): void {
    this.cancelling.add(runId);
  }

  observe(runId: string, usage: RunUsage): void {
    this.observed.set(runId, usage);
  }

  settle(runId: string): void {
    this.cancelling.delete(runId);
    this.observed.delete(runId);
  }

  updateLimits(patch: Partial<BudgetLimits> & { reset?: boolean }): BudgetSnapshot {
    const { reset, ...limitPatch } = patch;
    const now = Date.now();
    this.limits = validateLimits({ ...this.limits, ...limitPatch });
    if (reset) {
      this.cutoff = this.lastRow();
      const active = this.db.prepare("SELECT id FROM runs WHERE status IN ('queued', 'running')").all();
      this.carried = [...this.cancelling, ...active.map(row => String(row.id))];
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
    return this.getSnapshot().used;
  }

  getSnapshot(alreadyQueued = false): BudgetSnapshot {
    const rows = this.db
      .prepare(`SELECT id, status, usage_json FROM runs WHERE rowid > ? OR id IN (SELECT value FROM json_each(?))`)
      .all(this.cutoff, JSON.stringify(this.carried)) as Array<{ id: string; status: string; usage_json: string | null }>;

    const { maxCostUsd, maxTokens } = this.limits;
    const estimate = this.limits.estimatedRunCostUsd ?? Math.min(1, maxCostUsd ?? 1);
    const tokenEstimate = this.limits.estimatedRunTokens ?? Math.min(1000, maxTokens ?? 1000);
    let tokens = 0;
    let costUsd = 0;
    let reservedCostUsd = 0;
    let reservedTokens = 0;
    let unknown = 0;
    for (const row of rows) {
      if (row.status === "running" || row.status === "queued" || this.cancelling.has(row.id)) {
        const live = this.observed.get(row.id);
        reservedCostUsd += Math.max(estimate, live?.totalCostUsd ?? 0);
        reservedTokens += Math.max(tokenEstimate, (live?.inputTokens ?? 0) + (live?.outputTokens ?? 0) + (live?.cacheCreationTokens ?? 0));
        continue;
      }
      let usage: RunUsage = {};
      try {
        if (row.usage_json) usage = JSON.parse(row.usage_json) ?? {};
      } catch {
        usage = {};
      }
      tokens += (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0) + (usage.cacheCreationTokens ?? 0);
      if (typeof usage.totalCostUsd === "number" && usage.totalCostUsd >= 0) costUsd += usage.totalCostUsd;
      else if (row.status !== "cancelled") unknown++;
    }

    const used = {
      tokens,
      costUsd: Number(costUsd.toFixed(6)),
      runs: rows.length,
      wallMs: Math.max(0, Date.now() - this.wallStartedAtMs),
    };
    const unreportedCostUsd = unknown * estimate;
    const additional = alreadyQueued ? 0 : 1;
    const projectedCost = Number((costUsd + reservedCostUsd + unreportedCostUsd + additional * estimate).toPrecision(15));
    const projectedTokens = tokens + reservedTokens + additional * tokenEstimate;
    let exhaustedReason: string | null = null;

    if (typeof maxTokens === "number" && (tokens >= maxTokens || projectedTokens > maxTokens)) {
      exhaustedReason = `Token budget exhausted (${projectedTokens} / ${maxTokens}, including estimates)`;
    } else if (typeof maxCostUsd === "number" && (costUsd >= maxCostUsd || projectedCost > maxCostUsd)) {
      exhaustedReason = `Cost budget exhausted ($${projectedCost.toFixed(4)} / $${maxCostUsd.toFixed(4)}, including estimates)`;
    } else if (typeof this.limits.maxRuns === "number" && used.runs + additional > this.limits.maxRuns) {
      exhaustedReason = `Run count budget exhausted (${used.runs} / ${this.limits.maxRuns})`;
    } else if (typeof this.limits.maxWallMs === "number" && used.wallMs >= this.limits.maxWallMs) {
      exhaustedReason = `Wall time budget exhausted (${used.wallMs}ms / ${this.limits.maxWallMs}ms)`;
    }

    return {
      limits: this.getLimits(),
      used,
      reservedCostUsd,
      unreportedCostUsd,
      reservedTokens,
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
