import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type {
  AgentDescriptor,
  BoardItem,
  ContextPacket,
  DivergencePayload,
  RunDetail,
  RunEffort,
  RunPurpose,
  RunResult,
  RunResultBlock,
  RunState,
  RunSummary,
  RunUsage,
} from "@keel/shared";
import { KernelError } from "../infrastructure/errors.ts";
import { submissionRef, type BlackboardService } from "./blackboard.ts";
import type { BudgetService } from "./budget.ts";
import { parseKeelResultBlock, truncateSummary } from "./result-block.ts";
import { RunInvocation } from "./run-invocation.ts";
import { storedRunText } from "./run-output.ts";
import { AdapterEnvironmentError, cooldownMs, invokeAdapter, recoveryStep } from "./availability.ts";
import type { WorktreeService } from "./worktree.ts";
import type { FileRadar } from "./file-radar.ts";
import { supportsEffort } from "../adapters/effort.ts";

const EFFORT_UNSUPPORTED = "这个成员不支持调整思考深度，按平时的设置运行。";

export interface AdapterInvokeOptions {
  cwd: string;
  timeoutMs: number;
  resumeSessionId?: string;
  signal?: AbortSignal;
  envOverrides?: Record<string, string>;
  effort?: RunEffort;
  onSessionId?: (sessionId: string) => void;
  onUsage?: (usage: RunUsage) => void;
  onStreamEvent?: (event: { kind: string; text?: string; raw?: unknown }) => void;
}

export interface AdapterInvokeResult {
  output: string;
  sessionId?: string;
  usage?: RunUsage;
}

export interface AgentAdapter {
  readonly kind: AgentDescriptor["adapter"];
  invoke(agent: AgentDescriptor, packet: ContextPacket, options: AdapterInvokeOptions): Promise<AdapterInvokeResult>;
}

export interface RunTokenContext {
  reviewVersion?: number;
  runId: string;
  sharedCwd?: string;
  agentId: string;
  itemId: string | null;
  purpose: RunPurpose;
  reviewItemId?: string;
  hop: number;
  skipReview: boolean;
  submitted: boolean;
  blocked: boolean;
  submitSummary?: string;
  /** Card already claimed during this swarm offer run (one claim per offer). */
  offerClaimedItemId?: string;
  /** Cards bid on during this bid run. */
  offerBids?: string[];
}

export interface EnqueueRunOptions {
  serverRetry?: boolean;
  reviewVersion?: number;
  sliceId?: string;
  purpose?: RunPurpose;
  reviewItemId?: string;
  /** May still be computing when the run is queued; the run waits for it before it starts. */
  reviewDiff?: string | null | Promise<string | null>;
  useWorktree?: boolean;
  timeoutMs?: number;
  resumeSessionId?: string;
  cwd?: string;
  envOverrides?: Record<string, string>;
  skipReview?: boolean;
  hop?: number;
  requireSubmission?: boolean;
  /** Task run on a slice that neither resumes nor overwrites the member's saved session for it. */
  freshSession?: boolean;
  /** Thinking depth for this run; absent means the member's usual setting. */
  effort?: RunEffort;
}

interface QueuedRunEntry {
  runId: string;
  agentId: string;
  prompt: string;
  options: EnqueueRunOptions;
  cancelled: boolean;
  resolve: (result: RunResult) => void;
}

interface ActiveRun {
  agent: AgentDescriptor;
  options: EnqueueRunOptions;
  tokenCtx: RunTokenContext;
  invocation: RunInvocation;
  startMs: number;
  controller: AbortController;
  resumeId?: string;
}

function mapLegacyStatus(raw: string): RunState {
  if (raw === "done") return "finished";
  if (raw === "error") return "failed";
  if (
    raw === "queued" ||
    raw === "running" ||
    raw === "finished" ||
    raw === "failed" ||
    raw === "cancelled" ||
    raw === "unsubmitted"
  ) {
    return raw;
  }
  return "failed";
}

function mapPurpose(raw: unknown): RunPurpose {
  if (raw === "self_check" || raw === "review" || raw === "swarm_offer" || raw === "swarm_bid" || raw === "recommend") {
    return raw;
  }
  return "task";
}

function rowToRunSummary(row: Record<string, unknown>): RunSummary {
  let usage: RunUsage | null = null;
  if (row.usage_json) {
    try {
      usage = JSON.parse(String(row.usage_json)) as RunUsage;
    } catch {
      usage = null;
    }
  }
  return {
    effort: row.effort === "high" || row.effort === "max" ? row.effort : null,
    effortNote: row.effort_note ? String(row.effort_note) : null,
    runId: String(row.id),
    agentId: String(row.agent_id),
    itemId: row.slice_id ? String(row.slice_id) : null,
    purpose: mapPurpose(row.purpose),
    state: mapLegacyStatus(String(row.status)),
    startedAt: String(row.started_at),
    finishedAt: row.finished_at ? String(row.finished_at) : null,
    durationMs: row.duration_ms !== null && row.duration_ms !== undefined ? Number(row.duration_ms) : null,
    summary: row.summary ? String(row.summary) : null,
    sessionId: row.session_id ? String(row.session_id) : null,
    error: row.error ? String(row.error) : null,
    submitted: Number(row.submitted ?? 0) === 1,
    usage,
  };
}

function rowToRunDetail(row: Record<string, unknown>): RunDetail {
  let resultBlock: RunResultBlock | null = null;
  if (row.result_block) {
    try {
      resultBlock = JSON.parse(String(row.result_block)) as RunResultBlock;
    } catch {
      resultBlock = null;
    }
  }
  return {
    ...rowToRunSummary(row),
    output: row.output ? String(row.output) : "",
    resultBlock,
  };
}

/** Card fields people and members write for each other; everything else on the card is kernel bookkeeping. */
const NOTE_FIELDS = ["note", "notes"];
/** How many recent task events a member gets up front; older ones are available through `keel runs`. */
const HISTORY_LIMIT = 5;

function describeTaskFacts(item: BoardItem, attempt: number | null, skipReview: boolean | undefined): string[] {
  const facts: string[] = [];
  const { payload } = item;
  if (typeof payload.acceptanceCommand === "string" && payload.acceptanceCommand.trim()) {
    facts.push(`Acceptance command: ${payload.acceptanceCommand.trim()} (runs automatically after you submit)`);
  }
  if (Array.isArray(payload.allowedPaths) && payload.allowedPaths.length > 0) {
    facts.push(`Allowed paths: ${payload.allowedPaths.map(String).join(", ")} (changes elsewhere are sent back)`);
  }
  if (attempt !== null) {
    facts.push(`Attempt: ${attempt}${attempt > 1 ? ` (${attempt - 1} earlier run${attempt > 2 ? "s" : ""} on this task)` : ""}`);
  }
  if (skipReview !== undefined) {
    facts.push(skipReview
      ? "Review: none; your submission is merged directly."
      : "Review: your submission is reviewed before it is merged.");
  }
  if (payload.critical === true) facts.push("Critical task: yes");
  if (typeof payload.timeoutMs === "number" && payload.timeoutMs > 0) {
    const ms = payload.timeoutMs;
    facts.push(`Time limit per run: ${ms < 60_000 ? `${Math.ceil(ms / 1000)} s` : `${Math.round(ms / 60_000)} min`}`);
  }
  for (const key of NOTE_FIELDS) {
    const value = payload[key];
    if (typeof value === "string" && value.trim()) facts.push(`Note: ${value.trim()}`);
  }
  return facts;
}

export class RuntimeService {
  private readonly db: DatabaseSync;
  private readonly board: BlackboardService;
  private readonly adapters = new Map<AgentDescriptor["adapter"], AgentAdapter>();
  private readonly registrationOrder = new Map<string, number>();
  private readonly defaultTimeoutMs: number;
  private readonly workspaceDir: string;
  private keelUrl: string;
  private budget?: BudgetService;
  private worktree?: WorktreeService;
  private radar?: FileRadar;
  private onSubmit?: (ctx: RunTokenContext, summary: string) => Promise<unknown>;
  private shouldAutoApproveSubtasks?: () => boolean;

  private readonly activeSessions = new Set<string>();
  private readonly activeTokens = new Map<string, RunTokenContext>();
  private readonly unavailable = new Map<string, NonNullable<AgentDescriptor["unavailable"]>>();
  private readonly runIdToToken = new Map<string, string>();
  private readonly abortControllers = new Map<string, AbortController>();
  private readonly agentQueues = new Map<string, QueuedRunEntry[]>();
  private readonly runningAgents = new Set<string>();
  private readonly pendingPromises = new Set<Promise<unknown>>();
  private readonly sessionCumulativeCost = new Map<string, number>();

  constructor(
    db: DatabaseSync,
    board: BlackboardService,
    defaultTimeoutMs: number,
    workspaceDir: string,
    keelUrl = "http://127.0.0.1:4318",
  ) {
    this.db = db;
    this.board = board;
    this.defaultTimeoutMs = defaultTimeoutMs;
    this.workspaceDir = workspaceDir;
    this.keelUrl = keelUrl;
  }

  setKeelUrl(url: string): void {
    this.keelUrl = url;
  }

  getWorkspaceDir(): string {
    return this.workspaceDir;
  }

  setBudgetService(budget: BudgetService): void {
    this.budget = budget;
  }

  setWorktreeService(worktree: WorktreeService): void {
    this.worktree = worktree;
  }

  setFileRadar(radar: FileRadar): void {
    this.radar = radar;
  }

  setOnSubmit(handler: (ctx: RunTokenContext, summary: string) => Promise<unknown>): void {
    this.onSubmit = handler;
  }

  setAutoApproveSubtasksProvider(provider: () => boolean): void {
    this.shouldAutoApproveSubtasks = provider;
  }

  async invokeDirectForSecretary(
    agent: AgentDescriptor,
    prompt: string,
    timeoutMs: number,
    itemId?: string,
  ): Promise<string> {
    this.budget?.assertWithinBudget();
    if (agent.unavailable) throw new KernelError(recoveryStep(agent, agent.unavailable.reason), 409, "AGENT_UNAVAILABLE");
    const adapter = this.adapters.get(agent.adapter);
    if (!adapter) {
      throw new KernelError(`No adapter registered for ${agent.adapter}`, 400);
    }
    const runId = `run_${crypto.randomBytes(5).toString("hex")}`;
    const startedAt = new Date().toISOString();
    const startMs = Date.now();
    this.db
      .prepare(
        `INSERT INTO runs
         (id, agent_id, slice_id, session_id, purpose, status, skip_review, prompt, started_at)
         VALUES (?, ?, ?, NULL, 'recommend', 'running', 0, ?, ?)`,
      )
      .run(runId, agent.id, itemId ?? null, storedRunText(prompt), startedAt);

    this.board.appendEvent(
      agent.id,
      "run.started",
      {
        runId,
        sliceId: itemId ?? null,
        purpose: "recommend",
        resumeSessionId: null,
      },
      itemId ?? null,
    );

    const packet: ContextPacket = {
      intent: this.board.getActiveIntent(),
      slice: null,
      inbox: [],
      relatedDivergences: [],
      prompt,
      agentId: agent.id,
      runId,
    };

    let settled = false;
    let observedUsage: RunUsage | undefined;
    try {
      const res = await invokeAdapter(adapter, agent, packet, {
        cwd: agent.cwd ?? this.workspaceDir,
        timeoutMs,
        envOverrides: agent.env,
        onUsage: usage => {
          observedUsage = usage;
          this.budget?.observe(runId, usage);
        },
      });
      const durationMs = Date.now() - startMs;
      const normalizedUsage = this.normalizeRunUsage(
        agent.adapter,
        res.usage ?? observedUsage,
        res.sessionId,
        false,
        agent.id,
        itemId,
        true,
      );
      const usageJson = normalizedUsage ? JSON.stringify(normalizedUsage) : null;
      const storedOutput = storedRunText(res.output);
      const summary = truncateSummary(storedOutput, 400);
      this.db
        .prepare(
          `UPDATE runs
           SET status = 'finished', session_id = ?, output = ?, summary = ?, usage_json = ?, duration_ms = ?, finished_at = ?
           WHERE id = ?`,
        )
        .run(
          res.sessionId ?? null,
          storedOutput,
          summary,
          usageJson,
          durationMs,
          new Date().toISOString(),
          runId,
        );
      settled = true;
      this.board.appendEvent(
        agent.id,
        "run.finished",
        {
          runId,
          ok: true,
          purpose: "recommend",
          state: "finished",
          sessionId: res.sessionId ?? null,
          durationMs,
          summary,
          submitted: false,
          ...(normalizedUsage ? { usage: normalizedUsage } : {}),
        },
        itemId ?? null,
      );
      return res.output;
    } catch (err) {
      const durationMs = Date.now() - startMs;
      const issue = err instanceof AdapterEnvironmentError ? err.issue : undefined;
      if (issue) this.unavailable.set(agent.id, { reason: issue, until: Date.now() + cooldownMs });
      const error = issue ? recoveryStep(agent, issue) : err instanceof Error ? err.message : String(err);
      this.db
        .prepare(
          `UPDATE runs SET status = 'failed', error = ?, duration_ms = ?, finished_at = ?, usage_json = ? WHERE id = ?`,
        )
        .run(error, durationMs, new Date().toISOString(), observedUsage ? JSON.stringify(observedUsage) : null, runId);
      settled = true;
      this.board.appendEvent(
        agent.id,
        "run.finished",
        {
          runId,
          ok: false,
          purpose: "recommend",
          state: "failed",
          sessionId: null,
          error,
          durationMs,
          summary: error.slice(0, 400),
          submitted: false,
        },
        itemId ?? null,
      );
      if (issue) throw new KernelError(error, 409, "AGENT_UNAVAILABLE");
      throw err;
    } finally {
      this.budget?.settle(runId);
      if (!settled) {
        const durationMs = Date.now() - startMs;
        this.db
          .prepare(
            `UPDATE runs SET status = 'failed', error = 'Recommendation aborted unexpectedly', duration_ms = ?, finished_at = ? WHERE id = ? AND status = 'running'`,
          )
          .run(durationMs, new Date().toISOString(), runId);
      }
    }
  }

  registerAdapter(adapter: AgentAdapter): void {
    this.adapters.set(adapter.kind, adapter);
  }

  registerAgent(agent: AgentDescriptor): AgentDescriptor {
    const costTier = agent.costTier ?? 2;
    if (![0, 1, 2, 3].includes(costTier)) throw new KernelError("costTier must be 0, 1, 2 or 3.", 400);
    this.db
      .prepare(
        `INSERT OR REPLACE INTO agents
         (id, name, adapter, role, capabilities, status, command, extra_args, default_timeout_ms, env_json, cwd, cost_tier)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        agent.id,
        agent.name,
        agent.adapter,
        agent.role,
        JSON.stringify(agent.capabilities),
        agent.status,
        agent.command ?? null,
        agent.extraArgs ? JSON.stringify(agent.extraArgs) : null,
        agent.defaultTimeoutMs ?? null,
        agent.env ? JSON.stringify(agent.env) : null,
        agent.cwd ?? null,
        costTier,
      );
    if (!this.registrationOrder.has(agent.id)) this.registrationOrder.set(agent.id, this.registrationOrder.size);
    return { ...agent, costTier };
  }

  taskMembers(): AgentDescriptor[] {
    return this.listAgents()
      .filter((agent) => agent.role === "member" && !agent.unavailable && !agent.retired && this.adapters.has(agent.adapter))
      .map((agent) => this.runningAgents.has(agent.id) ? { ...agent, status: "running" as const } : agent)
      .sort((left, right) => this.registrationOrder.get(left.id)! - this.registrationOrder.get(right.id)!);
  }

  listAgents(): AgentDescriptor[] {
    const rows = this.db.prepare(`SELECT * FROM agents ORDER BY id ASC`).all() as Record<string, unknown>[];
    return rows.map((row) => {
      const id = String(row.id);
      const queue = this.agentQueues.get(id);
      const pause = this.unavailable.get(id);
      if (pause && pause.until <= Date.now()) this.unavailable.delete(id);
      return {
        id,
        unavailable: this.unavailable.get(id),
        retired: this.registrationOrder.has(id) ? undefined : true,
        name: String(row.name),
        costTier: Number(row.cost_tier) as AgentDescriptor["costTier"],
        adapter: String(row.adapter) as AgentDescriptor["adapter"],
        role: String(row.role) as AgentDescriptor["role"],
        capabilities: JSON.parse(String(row.capabilities)) as string[],
        status: String(row.status) as AgentDescriptor["status"],
        command: row.command ? String(row.command) : undefined,
        extraArgs: row.extra_args ? (JSON.parse(String(row.extra_args)) as string[]) : undefined,
        defaultTimeoutMs:
          row.default_timeout_ms !== null && row.default_timeout_ms !== undefined
            ? Number(row.default_timeout_ms)
            : undefined,
        env: row.env_json ? (JSON.parse(String(row.env_json)) as Record<string, string>) : undefined,
        cwd: row.cwd ? String(row.cwd) : undefined,
        queueLength: queue ? queue.filter((e) => !e.cancelled).length : 0,
      };
    });
  }

  getAgent(agentId: string): AgentDescriptor | null {
    return this.listAgents().find((a) => a.id === agentId) ?? null;
  }

  recoverInterruptedRuns(): number {
    // One transaction: if the kernel stops midway, every run is still found on the next start.
    // Records are broadcast after commit, so listeners that start replacement runs see the final state.
    return this.board.atomically(() => this.recoverInterruptedRunsNow());
  }

  private recoverInterruptedRunsNow(): number {
    const now = new Date().toISOString();
    const staleRuns = this.db
      .prepare(`SELECT id, agent_id, slice_id, purpose, submitted FROM runs WHERE status IN ('queued', 'running')`)
      .all() as Array<{ id: string; agent_id: string; slice_id: string | null; purpose: string; submitted: number }>;

    const error = "Interrupted by kernel restart";
    this.db.prepare(`UPDATE runs SET status = 'failed', error = ?, finished_at = ?
      WHERE status IN ('queued', 'running')`).run(error, now);
    this.db.prepare(`UPDATE agents SET status = 'idle' WHERE status = 'running'`).run();
    for (const row of staleRuns) {
      const item = row.slice_id ? this.board.getItem(row.slice_id) : null;
      const check = item?.payload.selfCheck as { runId?: string } | undefined;
      const purpose = check?.runId === row.id ? "self_check" : mapPurpose(row.purpose);
      if (purpose === "task" && !row.submitted && item?.status === "active" &&
          item.owner === row.agent_id && item.ownerState === "editing") {
        if (item.payload.activeConflictRunId === row.id) {
          this.board.flagBlocked(item.id, "tianqing-secretary", "处理合并冲突时运行中断，请检查工作副本。");
        } else {
          this.board.releaseOwner(item.id, row.agent_id, "idle");
        }
      }
      this.board.appendEvent(row.agent_id, "run.finished", {
        runId: row.id, purpose, state: "failed", ok: false, error, summary: error,
        submitted: Boolean(row.submitted), interrupted: true,
      }, row.slice_id);
    }
    // An acceptance check is not a run: the card itself records that a check was under way.
    for (const item of this.board.listItems({ zone: "tasks", status: "active" })) {
      const check = item.payload.pendingCheck as { version?: number } | undefined;
      if (!check || item.ownerState !== "reviewing" || check.version !== submissionRef(item).version) continue;
      this.board.appendEvent("tianqing-secretary", "review.check_interrupted", {
        itemId: item.id, version: check.version,
      }, item.id);
    }
    return staleRuns.length;
  }

  verifyRunToken(token: string): RunTokenContext | null {
    return this.activeTokens.get(token) ?? null;
  }

  getRunTokenContextByRunId(runId: string): RunTokenContext | null {
    const token = this.runIdToToken.get(runId);
    return token ? (this.activeTokens.get(token) ?? null) : null;
  }

  markRunSubmitted(runId: string, summary?: string): void {
    const ctx = this.getRunTokenContextByRunId(runId);
    if (ctx) {
      ctx.submitted = true;
      if (summary && summary.trim().length > 0) {
        ctx.submitSummary = summary.trim();
      }
    }
    this.db.prepare(`UPDATE runs SET submitted = 1 WHERE id = ?`).run(runId);
  }

  markRunBlocked(runId: string): void {
    const ctx = this.getRunTokenContextByRunId(runId);
    if (ctx) {
      ctx.blocked = true;
    }
  }

  getSavedSession(agentId: string, itemId: string): string | undefined {
    const row = this.db
      .prepare(`SELECT session_id FROM agent_sessions WHERE agent_id = ? AND item_id = ?`)
      .get(agentId, itemId) as { session_id: string } | undefined;
    return row?.session_id;
  }

  saveSession(agentId: string, itemId: string, sessionId: string): void {
    this.db
      .prepare(
        `INSERT INTO agent_sessions (agent_id, item_id, session_id, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(agent_id, item_id) DO UPDATE SET
           session_id = excluded.session_id,
           last_total_cost_usd = CASE
             WHEN agent_sessions.session_id = excluded.session_id THEN agent_sessions.last_total_cost_usd
             ELSE NULL
           END,
           updated_at = excluded.updated_at`,
      )
      .run(agentId, itemId, sessionId, new Date().toISOString());
  }

  private getLastSessionCumulativeCost(sessionId: string): number | undefined {
    const inMemory = this.sessionCumulativeCost.get(sessionId);
    if (inMemory !== undefined) {
      return inMemory;
    }
    const row = this.db
      .prepare(
        `SELECT last_total_cost_usd FROM agent_sessions
         WHERE session_id = ? AND last_total_cost_usd IS NOT NULL
         ORDER BY updated_at DESC LIMIT 1`,
      )
      .get(sessionId) as { last_total_cost_usd: number } | undefined;
    if (row && typeof row.last_total_cost_usd === "number" && Number.isFinite(row.last_total_cost_usd)) {
      this.sessionCumulativeCost.set(sessionId, row.last_total_cost_usd);
      return row.last_total_cost_usd;
    }
    return undefined;
  }

  private saveSessionCumulativeCost(
    sessionId: string,
    cumulativeCostUsd: number,
    agentId?: string,
    itemId?: string,
  ): void {
    this.sessionCumulativeCost.set(sessionId, cumulativeCostUsd);
    if (agentId && itemId) {
      this.db
        .prepare(
          `UPDATE agent_sessions
           SET last_total_cost_usd = ?, updated_at = ?
           WHERE agent_id = ? AND item_id = ? AND session_id = ?`,
        )
        .run(cumulativeCostUsd, new Date().toISOString(), agentId, itemId, sessionId);
    } else {
      this.db
        .prepare(
          `UPDATE agent_sessions
           SET last_total_cost_usd = ?, updated_at = ?
           WHERE session_id = ?`,
        )
        .run(cumulativeCostUsd, new Date().toISOString(), sessionId);
    }
  }

  private normalizeRunUsage(
    adapterKind: AgentDescriptor["adapter"],
    rawUsage: RunUsage | undefined,
    sessionId: string | undefined,
    isResumed: boolean,
    agentId: string,
    itemId?: string,
    markUnreported = false,
  ): RunUsage | undefined {
    if (!rawUsage) {
      return markUnreported ? { unreported: true } : undefined;
    }
    const hasMetrics =
      rawUsage.inputTokens !== undefined ||
      rawUsage.outputTokens !== undefined ||
      rawUsage.cachedInputTokens !== undefined ||
      rawUsage.cacheCreationTokens !== undefined ||
      rawUsage.totalCostUsd !== undefined;
    if (!hasMetrics) {
      return markUnreported ? { unreported: true } : undefined;
    }
    // Claude CLI reports session-cumulative total_cost_usd; convert to per-run incremental cost.
    if (adapterKind === "claude-cli" && rawUsage.totalCostUsd !== undefined && sessionId) {
      const prevCumulative = this.getLastSessionCumulativeCost(sessionId);
      const rawCost = rawUsage.totalCostUsd;
      const incrementalCost =
        isResumed && prevCumulative !== undefined && rawCost >= prevCumulative
          ? Number((rawCost - prevCumulative).toFixed(6))
          : rawCost;
      this.saveSessionCumulativeCost(sessionId, rawCost, agentId, itemId);
      return {
        ...rawUsage,
        totalCostUsd: incrementalCost,
      };
    }
    return rawUsage;
  }

  clearSavedSession(agentId: string, itemId: string): void {
    this.db
      .prepare(`DELETE FROM agent_sessions WHERE agent_id = ? AND item_id = ?`)
      .run(agentId, itemId);
  }

  listRuns(filter: { itemId?: string; agentId?: string; limit?: number } = {}): RunSummary[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter.itemId) {
      clauses.push("slice_id = ?");
      params.push(filter.itemId);
    }
    if (filter.agentId) {
      clauses.push("agent_id = ?");
      params.push(filter.agentId);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.min(Math.max(filter.limit ?? 50, 1), 200);
    const rows = this.db
      .prepare(`SELECT * FROM runs ${where} ORDER BY started_at DESC LIMIT ?`)
      .all(...params, limit) as Record<string, unknown>[];
    return rows.map(rowToRunSummary);
  }

  getRun(runId: string): RunDetail | null {
    const row = this.db.prepare(`SELECT * FROM runs WHERE id = ?`).get(runId) as
      | Record<string, unknown>
      | undefined;
    if (!row) {
      return null;
    }
    const detail = rowToRunDetail(row);
    const progressRows = this.db
      .prepare(
        `SELECT seq, at, payload FROM ledger_events
         WHERE kind = 'run.progress' AND json_extract(payload, '$.runId') = ?
         ORDER BY seq ASC`,
      )
      .all(runId) as Array<{ seq: number; at: string; payload: string }>;
    detail.progress = progressRows.map((p) => {
      const parsed = JSON.parse(String(p.payload)) as { text?: string };
      return { seq: Number(p.seq), at: String(p.at), text: String(parsed.text ?? "") };
    });

    const allArtifacts = detail.itemId ? this.board.getArtifactsForItem(detail.itemId) : [];
    detail.artifacts = allArtifacts.filter(
      (a) =>
        a.payload.runId === runId ||
        (Array.isArray(a.payload.runIds) && (a.payload.runIds as unknown[]).includes(runId)),
    );
    return detail;
  }

  /** Follow-up work started by a run (for example git after a self-check); waitIdle waits for it too. */
  trackBackground(work: Promise<unknown>): void {
    const tracked = work.then(() => undefined, () => undefined);
    this.pendingPromises.add(tracked);
    void tracked.finally(() => this.pendingPromises.delete(tracked));
  }

  async waitIdle(): Promise<void> {
    while (this.pendingPromises.size > 0) {
      await Promise.allSettled([...this.pendingPromises]);
    }
  }

  buildContextPacket(
    agentId: string,
    prompt: string,
    sliceId?: string,
    runId?: string,
    purpose: RunPurpose = "task",
    reviewDiff?: string | null,
    skipReview?: boolean,
  ): ContextPacket {
    const intent = this.board.getActiveIntent();
    const slice = sliceId ? this.board.getItem(sliceId) : null;
    const inbox = this.board.getInbox(agentId, 10);

    const allActiveDivergences = this.board.listItems({
      zone: "divergences",
      status: "active",
    }) as BoardItem<DivergencePayload>[];

    const relatedDivergences = slice
      ? allActiveDivergences.filter((d) => {
          const links = d.payload.links as { derivedFrom?: unknown } | undefined;
          const derived = Array.isArray(links?.derivedFrom) ? links.derivedFrom : [];
          return (
            derived.includes(slice.id) ||
            d.payload.refItemId === slice.id ||
            d.payload.sliceId === slice.id
          );
        })
      : allActiveDivergences;

    const keelContext = slice ? this.board.getKeelContext(slice) : undefined;
    const sliceArtifacts = slice ? this.board.getArtifactsForItem(slice.id) : [];
    const lastReview = slice?.payload.lastReview as { verdict?: string; comment?: string } | undefined;
    const lastReviewComment =
      lastReview?.verdict === "changes" && typeof lastReview.comment === "string"
        ? lastReview.comment
        : null;
    const taskRun = purpose === "task" && Boolean(slice) && Boolean(runId);
    const attempt = taskRun
      ? Number((this.db.prepare(
          `SELECT COUNT(*) AS n FROM runs WHERE slice_id = ? AND purpose = 'task'
             AND rowid <= (SELECT rowid FROM runs WHERE id = ?)`,
        ).get(slice!.id, runId!) as { n: number }).n)
      : null;
    const taskFacts = slice && slice.zone !== "divergences"
      ? describeTaskFacts(slice, attempt || null, taskRun ? skipReview ?? false : undefined)
      : undefined;
    const fullHistory = slice ? this.board.taskHistory(slice.id) : [];
    const history = fullHistory.slice(-HISTORY_LIMIT);

    let writebackInstructions: string | undefined;
    if (purpose === "self_check") {
      writebackInstructions = 'You may report progress with keel progress "<update>". Review starts automatically when you finish.';
    } else if (purpose === "review") {
      writebackInstructions = [
        "Keel Peer Review Commands (KEEL_URL, KEEL_AGENT_ID, KEEL_RUN_ID, KEEL_RUN_TOKEN are pre-injected):",
        '- Approve submission: keel review approve "<concise approval note>"',
        '- Request changes: keel review changes "<specific actionable issues>"',
        '- Escalate dispute to human: keel review escalate "<reason>"',
        "Your working directory is a throwaway read-only snapshot of the submission. You may read files and run checks, but do not edit files; anything you change here is discarded. Record exactly one verdict, then stop.",
      ].join("\n");
    } else if (purpose === "swarm_offer") {
      writebackInstructions = [
        "Keel Swarm Claim Command (KEEL_URL, KEEL_AGENT_ID, KEEL_RUN_ID, KEEL_RUN_TOKEN are pre-injected):",
        '- Claim one task: keel claim <itemId> "<short reason>"',
        "- Or choose not to claim any task right now.",
        "Your working directory is a throwaway read-only snapshot of the main branch. Read whatever helps you decide, but do not edit files or start the work here; anything you change here is discarded.",
        "Claims are first come, first served. If the claim succeeds, stop immediately: the work starts in a separate run in your own working copy. If it fails because someone else already owns the card, pick another card or stop. Claim at most one card per offer.",
      ].join("\n");
    } else if (purpose === "swarm_bid") {
      writebackInstructions = [
        "Keel Bid Command (KEEL_URL, KEEL_AGENT_ID, KEEL_RUN_ID, KEEL_RUN_TOKEN are pre-injected):",
        '- Bid for a card: keel bid <itemId> "<why you fit, how you would do it, how confident you are>"',
        "- Or bid for nothing this round.",
        "Decide from the card titles, summaries and acceptance commands only; do not explore the repository or edit files. You may bid for at most 2 cards. The secretary allocates after the bidding window closes; then stop.",
      ].join("\n");
    } else if (slice) {
      writebackInstructions = [
        "Keel Write-Back Commands (environment KEEL_URL, KEEL_AGENT_ID, KEEL_RUN_ID, KEEL_RUN_TOKEN are pre-injected):",
        '- Report progress: keel progress "<one-line update>"',
        '- Attach artifact: keel artifact add --title "<title>" --kind <diff|doc|test|note> --body "<summary>" [--path <file>]',
        '- Ask teammate: keel mail <agentId> "<message>"',
        '- Flag blocker: keel block "<reason>"',
        '- Propose subtask: keel subtask "<title>" ["<details>"]',
        '- Submit for review: keel submit "<summary>"',
        "- Earlier runs on this task, only when you need the detail: keel runs, then keel run <runId> for one full output",
        "Your submit summary is what the next person on this task reads first. Say what you changed, why you changed it that way, and what is still unresolved (write \"nothing\" if so).",
        'Fallback: If you cannot run CLI commands, append a ```keel-result {"submit":"..."}``` JSON block at the very end of your final reply.',
      ].join("\n");
    }

    return {
      intent,
      slice,
      inbox,
      relatedDivergences,
      prompt,
      agentId,
      runId,
      keelContext,
      sliceArtifacts,
      taskFacts,
      history,
      earlierHistoryCount: fullHistory.length - history.length,
      lastReviewComment,
      reviewDiff: reviewDiff ?? null,
      writebackInstructions,
    };
  }

  assignItem(
    itemId: string,
    agentId: string,
    options: { skipReview?: boolean; timeoutMs?: number; prompt?: string; effort?: RunEffort } = {},
  ): { runId: string; queued: boolean; item: BoardItem } {
    const agent = this.getAgent(agentId);
    if (!agent) {
      throw new KernelError(`Agent not registered: ${agentId}`, 400, "AGENT_NOT_FOUND");
    }
    if (agent.retired) {
      throw new KernelError(`Agent is not in the current member config: ${agentId}`, 400, "AGENT_RETIRED");
    }
    const existingBefore = this.board.getItem(itemId);
    if (!existingBefore) {
      throw new KernelError(`Board item not found: ${itemId}`, 400, "ITEM_NOT_FOUND");
    }
    this.board.assertClaimableLeaf(existingBefore);
    // Check budget BEFORE claiming ownership or mutating payload so a 409 never leaves the card stuck.
    this.budget?.assertWithinBudget();

    const prevOwner = existingBefore.owner;
    const prevOwnerState = existingBefore.ownerState;
    let item = this.board.claimOwner(itemId, agentId, "editing");

    const autonomyObj =
      item.payload.autonomy && typeof item.payload.autonomy === "object"
        ? (item.payload.autonomy as { review?: string })
        : undefined;
    const hasExplicitAutonomyReview =
      autonomyObj?.review === "human" ||
      autonomyObj?.review === "peer" ||
      autonomyObj?.review === "none";

    const payloadPatch: Record<string, unknown> = {};
    // Do not let a default `skipReview: false` overwrite an explicit `payload.autonomy.review`.
    if (options.skipReview === true || (options.skipReview !== undefined && !hasExplicitAutonomyReview)) {
      payloadPatch.skipReview = options.skipReview;
    }
    if (options.timeoutMs !== undefined) {
      payloadPatch.timeoutMs = options.timeoutMs;
    }
    if (Object.keys(payloadPatch).length > 0) {
      item = this.board.amendItem({
        itemId: item.id,
        actor: "human-owner",
        payloadPatch,
        reason: "assign:options",
      });
    }

    const effectivePrompt =
      options.prompt?.trim() ||
      `Work on assigned task [${item.id}] "${item.title}". ${item.summary} When finished, submit your summary via \`keel submit\` or a \`\`\`keel-result\`\`\` block.`;

    const effectiveSkipReview =
      options.skipReview === true
        ? true
        : hasExplicitAutonomyReview
          ? autonomyObj!.review === "none"
          : (options.skipReview ?? item.payload.skipReview === true);

    try {
      const { runId, queued } = this.enqueueRun(agentId, effectivePrompt, {
        sliceId: item.id,
        purpose: "task",
        timeoutMs: options.timeoutMs,
        skipReview: effectiveSkipReview,
        requireSubmission: true,
        effort: options.effort,
      });
      return { runId, queued, item };
    } catch (err) {
      this.board.restoreOwnership(item.id, agentId, prevOwner, prevOwnerState, "assignment-failed");
      throw err;
    }
  }

  enqueueRun(
    agentId: string,
    prompt: string,
    options: EnqueueRunOptions = {},
  ): { runId: string; queued: boolean; done: Promise<RunResult> } {
    const agent = this.getAgent(agentId);
    if (!agent) {
      throw new KernelError(`Agent not registered: ${agentId}`, 400, "AGENT_NOT_FOUND");
    }
    if (agent.retired) {
      throw new KernelError(`Agent is not in the current member config: ${agentId}`, 400, "AGENT_RETIRED");
    }
    const adapter = this.adapters.get(agent.adapter);
    if (!adapter) {
      throw new KernelError(`No adapter registered for ${agent.adapter}`, 400);
    }

    if (agent.unavailable) throw new KernelError(recoveryStep(agent, agent.unavailable.reason), 409, "AGENT_UNAVAILABLE");
    const sessionLockKey = options.resumeSessionId ? `${agent.adapter}:${options.resumeSessionId}` : null;
    if (sessionLockKey && this.activeSessions.has(sessionLockKey)) {
      throw new KernelError(`Session ${sessionLockKey} already has an active run.`, 409);
    }

    const purpose: RunPurpose = options.purpose ?? "task";
    this.budget?.assertWithinBudget();
    if (purpose === "review" && options.reviewItemId) {
      const item = this.board.getItem(options.reviewItemId);
      if (item) options = { ...options, reviewVersion: submissionRef(item).version };
    }
    if (purpose === "task" && options.sliceId && options.timeoutMs === undefined) {
      const timeoutMs = this.board.getItem(options.sliceId)?.payload.timeoutMs;
      if (typeof timeoutMs === "number") options = { ...options, timeoutMs };
    }

    const runId = `run_${crypto.randomBytes(5).toString("hex")}`;
    const startedAt = new Date().toISOString();
    const isBusy = this.runningAgents.has(agentId) || (this.agentQueues.get(agentId)?.length ?? 0) > 0;

    if (options.effort !== undefined && options.effort !== "high" && options.effort !== "max") {
      throw new KernelError("effort must be high or max.", 400, "INVALID_EFFORT");
    }
    const effortNote = options.effort && !supportsEffort(agent.adapter) ? EFFORT_UNSUPPORTED : null;
    this.db
      .prepare(
        `INSERT INTO runs
         (id, agent_id, slice_id, session_id, purpose, status, skip_review, prompt, started_at, effort, effort_note)
         VALUES (?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?)`,
      )
      .run(
        runId,
        agentId,
        options.sliceId ?? null,
        options.resumeSessionId ?? null,
        purpose,
        options.skipReview ? 1 : 0,
        storedRunText(prompt),
        startedAt,
        options.effort ?? null,
        effortNote,
      );

    this.board.appendEvent(
      agentId,
      "run.queued",
      { runId, sliceId: options.sliceId ?? null, purpose, queued: isBusy, ...(options.effort ? { effort: options.effort } : {}) },
      options.sliceId ?? null,
    );

    let resolveRun!: (result: RunResult) => void;
    const done = new Promise<RunResult>((resolve) => {
      resolveRun = resolve;
    });

    const entry: QueuedRunEntry = {
      runId,
      agentId,
      prompt,
      options,
      cancelled: false,
      resolve: resolveRun,
    };

    let queue = this.agentQueues.get(agentId);
    if (!queue) {
      queue = [];
      this.agentQueues.set(agentId, queue);
    }
    queue.push(entry);

    const tracked = done.then(() => undefined, () => undefined);
    this.pendingPromises.add(tracked);
    tracked.finally(() => this.pendingPromises.delete(tracked));

    void this.pumpAgentQueue(agentId);
    return { runId, queued: isBusy, done };
  }

  async invokeAgent(
    agentId: string,
    prompt: string,
    options: EnqueueRunOptions = {},
  ): Promise<RunResult> {
    const { done } = this.enqueueRun(agentId, prompt, {
      requireSubmission: false,
      ...options,
    });
    return done;
  }

  cancelRun(runId: string, actor = "human-owner", reason = "Cancelled by user", budgetBlocked = false): { run: RunDetail; item: BoardItem | null } {
    const existing = this.getRun(runId);
    if (!existing) {
      throw new KernelError(`Run not found: ${runId}`, 400, "RUN_NOT_FOUND");
    }
    if (existing.state !== "queued" && existing.state !== "running") {
      throw new KernelError(`Run ${runId} is already ${existing.state} and cannot be cancelled.`, 409, "RUN_NOT_CANCELLABLE");
    }
    const activeTokenCtx = this.getRunTokenContextByRunId(runId);
    if (existing.submitted || activeTokenCtx?.submitted) {
      throw new KernelError(
        `Run ${runId} has already submitted and is finalizing; it cannot be cancelled.`,
        409,
        "RUN_NOT_CANCELLABLE",
      );
    }

    const now = new Date().toISOString();

    // Case 1: Still queued
    const queue = this.agentQueues.get(existing.agentId);
    const queuedIdx = queue ? queue.findIndex((e) => e.runId === runId) : -1;
    if (queuedIdx >= 0 && queue) {
      const entry = queue.splice(queuedIdx, 1)[0]!;
      entry.cancelled = true;
      this.db
        .prepare(`UPDATE runs SET status = 'cancelled', error = ?, finished_at = ?, duration_ms = 0 WHERE id = ?`)
        .run(reason, now, runId);
      this.board.appendEvent(
        actor,
        "run.cancelled",
        { runId, agentId: existing.agentId, wasQueued: true, reason },
        existing.itemId,
      );
      const item = this.restoreClaimedOnCancel(existing.itemId, existing.agentId, budgetBlocked && existing.purpose === "task");
      entry.resolve({
        runId,
        agentId: existing.agentId,
        ok: false,
        output: "",
        error: reason,
        durationMs: 0,
      });
      return { run: this.getRun(runId)!, item };
    }

    // Case 2: Currently running
    const controller = this.abortControllers.get(runId);
    if (controller) {
      this.budget?.markCancelling(runId);
      controller.abort();
    }
    this.db
      .prepare(`UPDATE runs SET status = 'cancelled', error = 'Cancelled by user', finished_at = ? WHERE id = ?`)
      .run(now, runId);
    this.board.appendEvent(
      actor,
      "run.cancelled",
      { runId, agentId: existing.agentId, wasQueued: false },
      existing.itemId,
    );
    const item = this.restoreClaimedOnCancel(existing.itemId, existing.agentId);
    return { run: this.getRun(runId)!, item };
  }

  private restoreClaimedOnCancel(itemId: string | null, agentId: string, budgetBlocked = false): BoardItem | null {
    if (!itemId) {
      return null;
    }
    const item = this.board.getItem(itemId);
    if (budgetBlocked) {
      if (item?.owner !== agentId || item.ownerState !== "editing") return item;
      return this.board.restoreOwnership(itemId, agentId, null, "idle", "budget-exhausted");
    }
    if (item && item.status !== "resolved" && item.owner === agentId && item.ownerState !== "reviewing") {
      return this.board.restoreOwnership(itemId, agentId, agentId, "editing", "run-stopped");
    }
    return item;
  }

  private async pumpAgentQueue(agentId: string): Promise<void> {
    if (this.runningAgents.has(agentId)) {
      return;
    }
    const queue = this.agentQueues.get(agentId);
    if (!queue || queue.length === 0) {
      return;
    }

    this.runningAgents.add(agentId);
    try {
      while (queue.length > 0) {
        const blocked = this.budget?.getSnapshot(true).exhaustedReason;
        if (blocked) {
          this.cancelRun(queue[0]!.runId, "tianqing-secretary", blocked, true);
          continue;
        }
        const entry = queue.shift()!;
        if (entry.cancelled) {
          continue;
        }
        const result = await this.executeRun(entry);
        entry.resolve(result);
      }
    } finally {
      this.runningAgents.delete(agentId);
      if ((this.agentQueues.get(agentId)?.length ?? 0) === 0) {
        this.agentQueues.delete(agentId);
      }
    }
  }

  private async executeRun(entry: QueuedRunEntry): Promise<RunResult> {
    const { runId, agentId, prompt, options } = entry;
    const agent = this.getAgent(agentId);
    if (!agent) return this.rejectQueuedRun(entry, `Agent not registered: ${agentId}`);
    if (agent.retired) return this.rejectQueuedRun(entry, `Agent is not in the current member config: ${agentId}`);
    const adapter = this.adapters.get(agent.adapter);
    if (!adapter) return this.rejectQueuedRun(entry, `No adapter registered for ${agent.adapter}`);

    const purpose: RunPurpose = options.purpose ?? "task";
    const effectiveResumeSessionId =
      purpose === "task"
        ? (options.resumeSessionId
          ?? (options.sliceId && !options.freshSession ? this.getSavedSession(agentId, options.sliceId) : undefined))
        : options.resumeSessionId;

    const sessionLockKey = effectiveResumeSessionId ? `${agent.adapter}:${effectiveResumeSessionId}` : null;
    if (sessionLockKey && this.activeSessions.has(sessionLockKey)) {
      return this.rejectQueuedRun(entry, `Session ${sessionLockKey} already has an active run.`);
    }
    if (sessionLockKey) {
      this.activeSessions.add(sessionLockKey);
    }
    const { token, tokenCtx, controller } = this.activateRun(entry, purpose);
    const invocation = new RunInvocation({
      board: this.board, worktree: this.worktree, radar: this.radar, agent, adapter, context: tokenCtx, options,
      signal: controller.signal, resumeId: effectiveResumeSessionId,
      baseCwd: options.cwd ?? agent.cwd ?? this.workspaceDir,
      timeoutMs: options.timeoutMs ?? agent.defaultTimeoutMs ?? this.defaultTimeoutMs,
      onUsage: usage => this.budget?.observe(runId, usage),
      onSessionId: (sessionId) => {
        this.db.prepare(`UPDATE runs SET session_id = ? WHERE id = ?`).run(sessionId, runId);
        if (options.sliceId && !options.freshSession) this.saveSession(agentId, options.sliceId, sessionId);
      },
      clearSavedSession: () => {
        if (options.sliceId) this.clearSavedSession(agentId, options.sliceId);
      },
    });
    const active: ActiveRun = {
      agent, options, tokenCtx, controller, invocation, startMs: Date.now(), resumeId: effectiveResumeSessionId,
    };
    try {
      if (agent.unavailable) throw new Error(recoveryStep(agent, agent.unavailable.reason));
      const reviewDiff = await options.reviewDiff;
      const packet = this.buildContextPacket(
        agentId, prompt, options.sliceId, runId, purpose, reviewDiff, options.skipReview,
      );
      await invocation.prepareWorkspace(packet);
      this.recordRunStarted(active, packet);
      const result = await invocation.invoke(packet, this.keelUrl, token);
      return controller.signal.aborted ? this.finishCancelledRun(active, result) : await this.finishRun(active, result);
    } catch (error) {
      return this.failRun(active, error);
    } finally {
      await invocation.dispose();
      this.activeTokens.delete(token);
      this.runIdToToken.delete(runId);
      this.abortControllers.delete(runId);
      if (sessionLockKey) this.activeSessions.delete(sessionLockKey);
    }
  }

  /**
   * A queued run that cannot start still closes its record, releases its budget reservation
   * and reports the failure, so retries, hand-offs and review recovery run as for any failure.
   */
  private rejectQueuedRun(entry: QueuedRunEntry, error: string): RunResult {
    const { runId, agentId, options } = entry;
    const purpose: RunPurpose = options.purpose ?? "task";
    this.db
      .prepare(`UPDATE runs SET status = 'failed', error = ?, finished_at = ?, duration_ms = 0 WHERE id = ?`)
      .run(error, new Date().toISOString(), runId);
    this.budget?.settle(runId);
    this.board.appendEvent(
      agentId,
      "run.finished",
      {
        runId, ok: false, purpose, state: "failed", sessionId: null, error, durationMs: 0,
        summary: error.slice(0, 400), submitted: false, notStarted: true,
      },
      options.sliceId ?? null,
    );
    return { runId, agentId, ok: false, output: "", error, durationMs: 0 };
  }

  private activateRun(entry: QueuedRunEntry, purpose: RunPurpose) {
    const { runId, agentId, options } = entry;
    const token = `ktok_${crypto.randomBytes(16).toString("hex")}`;
    const tokenCtx: RunTokenContext = {
      runId,
      agentId,
      itemId: options.sliceId ?? null,
      purpose,
      reviewItemId: options.reviewItemId,
      reviewVersion: options.reviewVersion,
      hop: options.hop ?? 0,
      skipReview: options.skipReview ?? false,
      submitted: false,
      blocked: false,
    };
    this.activeTokens.set(token, tokenCtx);
    this.runIdToToken.set(runId, token);

    const controller = new AbortController();
    this.abortControllers.set(runId, controller);
    return { token, tokenCtx, controller };
  }

  private recordRunStarted(active: ActiveRun, packet: ContextPacket): void {
    const { options, tokenCtx: { agentId, runId, purpose }, resumeId: effectiveResumeSessionId } = active;
    this.db.prepare(`UPDATE agents SET status = 'running' WHERE id = ?`).run(agentId);
    this.db
      .prepare(`UPDATE runs SET status = 'running', session_id = ? WHERE id = ?`)
      .run(effectiveResumeSessionId ?? null, runId);

    this.board.appendEvent(
      agentId,
      "run.started",
      {
        runId,
        sliceId: options.sliceId ?? null,
        purpose,
        resumeSessionId: effectiveResumeSessionId ?? null,
        reads: {
          intentId: packet.intent?.id ?? null,
          sliceId: packet.slice?.id ?? null,
          divergenceIds: packet.relatedDivergences.map((item) => item.id),
          inboxSeqs: packet.inbox.map((event) => event.seq),
        },
      },
      options.sliceId ?? null,
    );
  }

  private finishCancelledRun(active: ActiveRun, result: AdapterInvokeResult): RunResult {
    const { agent, options, startMs, tokenCtx: { runId, agentId }, invocation } = active;
    const { observedSessionId, observedUsage, usedResumeId } = invocation;
    const durationMs = Date.now() - startMs;
    const cancelledSid = observedSessionId ?? result.sessionId ?? null;
    if (cancelledSid && options.sliceId && !options.freshSession) {
      this.saveSession(agentId, options.sliceId, cancelledSid);
    }
    const cancelledUsage = this.normalizeRunUsage(
      agent.adapter,
      result.usage ?? observedUsage,
      cancelledSid ?? undefined,
      Boolean(usedResumeId && cancelledSid === usedResumeId),
      agentId,
      options.sliceId,
    );
    const cancelledUsageJson = cancelledUsage ? JSON.stringify(cancelledUsage) : null;
    this.db
      .prepare(`UPDATE runs SET duration_ms = ?, session_id = ?, usage_json = ?, error = 'Cancelled by user' WHERE id = ?`)
      .run(durationMs, cancelledSid, cancelledUsageJson, runId);
    this.budget?.settle(runId);
    this.db.prepare(`UPDATE agents SET status = 'idle' WHERE id = ?`).run(agentId);
    this.board.appendEvent(agentId, "run.finished", {
      runId, ok: false, purpose: active.tokenCtx.purpose, state: "cancelled", durationMs,
      ...(cancelledUsage ? { usage: cancelledUsage } : {}),
    }, options.sliceId ?? null);
    return {
      runId,
      agentId,
      ok: false,
      output: result.output,
      sessionId: cancelledSid ?? undefined,
      error: "Cancelled by user",
      durationMs,
    };
  }

  private async finishRun(active: ActiveRun, result: AdapterInvokeResult): Promise<RunResult> {
    const { agent, options, startMs, tokenCtx, invocation } = active;
    const { agentId, runId, purpose } = tokenCtx;
    const { observedSessionId, observedUsage, usedResumeId } = invocation;
    const resolvedSessionId = result.sessionId ?? observedSessionId ?? usedResumeId;
    if (resolvedSessionId && options.sliceId && !options.freshSession) {
      this.saveSession(agentId, options.sliceId, resolvedSessionId);
    }

    const resultBlock = parseKeelResultBlock(result.output);
    if (result.usage) {
      invocation.observedUsage = result.usage;
      this.budget?.observe(runId, result.usage);
    }
    if (resultBlock) {
      await this.applyResultBlock(tokenCtx, resultBlock);
    }

    const durationMs = Date.now() - startMs;
    const storedOutput = storedRunText(result.output);
    const summary = tokenCtx.submitSummary
      ? truncateSummary(tokenCtx.submitSummary, 400)
      : truncateSummary(storedOutput, 400);
    const requireSub = options.requireSubmission === true && Boolean(options.sliceId);
    const isUnsubmitted = requireSub && !tokenCtx.submitted && !tokenCtx.blocked;
    const finalState: RunState = isUnsubmitted ? "unsubmitted" : "finished";
    const normalizedUsage = this.normalizeRunUsage(
      agent.adapter,
      result.usage ?? observedUsage,
      resolvedSessionId,
      Boolean(usedResumeId && resolvedSessionId === usedResumeId),
      agentId,
      options.sliceId,
      true,
    );
    const usageJson = normalizedUsage ? JSON.stringify(normalizedUsage) : null;

    this.db
      .prepare(
        `UPDATE runs
         SET status = ?, session_id = ?, output = ?, summary = ?, result_block = ?, usage_json = ?, duration_ms = ?, submitted = ?, finished_at = ?
         WHERE id = ?`,
      )
      .run(
        finalState,
        resolvedSessionId ?? null,
        storedOutput,
        summary,
        resultBlock ? JSON.stringify(resultBlock) : null,
        usageJson,
        durationMs,
        tokenCtx.submitted ? 1 : 0,
        new Date().toISOString(),
        runId,
      );
    this.db.prepare(`UPDATE agents SET status = 'idle' WHERE id = ?`).run(agentId);

    this.budget?.settle(runId);
    if (isUnsubmitted && options.sliceId) {
      this.restoreClaimedOnCancel(options.sliceId, agentId);
      this.board.flagHighlight(
        options.sliceId,
        "tianqing-secretary",
        `${agent.name} 完成了运行 (${runId})，但未调用 submit 或返回 keel-result 块，请查看运行输出。`,
      );
    }

    this.board.appendEvent(
      agentId,
      "run.finished",
      {
        runId,
        ok: true,
        purpose,
        state: finalState,
        sessionId: resolvedSessionId ?? null,
        durationMs,
        summary,
        submitted: tokenCtx.submitted,
        ...(normalizedUsage ? { usage: normalizedUsage } : {}),
      },
      options.sliceId ?? null,
    );

    return {
      runId,
      agentId,
      ok: true,
      output: result.output,
      sessionId: resolvedSessionId,
      durationMs,
    };
  }

  private failRun(active: ActiveRun, err: unknown): RunResult {
    const { agent, options, startMs, tokenCtx, controller, invocation, resumeId: effectiveResumeSessionId } = active;
    const { agentId, runId, purpose } = tokenCtx;
    const { observedSessionId, observedUsage } = invocation;
    const durationMs = Date.now() - startMs;
    const wasCancelled = controller.signal.aborted;
    const issue = wasCancelled ? undefined : agent.unavailable?.reason ?? (err instanceof AdapterEnvironmentError ? err.issue : undefined);
    const retryServer = issue === "timeout" && !agent.unavailable && !options.serverRetry &&
      Boolean(options.sliceId) && !tokenCtx.submitted && (purpose === "task" || purpose === "review");
    if (issue && !retryServer && !agent.unavailable) this.unavailable.set(agentId, { reason: issue, until: Date.now() + cooldownMs });
    const error = issue ? recoveryStep(agent, issue) : wasCancelled
      ? "Cancelled by user"
      : err instanceof Error
        ? err.message
        : String(err);
    const finalState: RunState = wasCancelled ? "cancelled" : "failed";

    if (observedSessionId && options.sliceId && !options.freshSession) {
      this.saveSession(agentId, options.sliceId, observedSessionId);
    }
    const failedUsage = this.normalizeRunUsage(
      agent.adapter,
      observedUsage,
      observedSessionId,
      Boolean(effectiveResumeSessionId && observedSessionId === effectiveResumeSessionId),
      agentId,
      options.sliceId,
    );
    const failedUsageJson = failedUsage ? JSON.stringify(failedUsage) : null;

    this.db
      .prepare(
        `UPDATE runs SET status = ?, session_id = ?, usage_json = ?, error = ?, duration_ms = ?, finished_at = ? WHERE id = ?`,
      )
      .run(finalState, observedSessionId ?? null, failedUsageJson, error, durationMs, new Date().toISOString(), runId);
    this.budget?.settle(runId);
    this.db.prepare(`UPDATE agents SET status = 'idle' WHERE id = ?`).run(agentId);
    this.board.appendEvent(
      agentId,
      "run.finished",
      {
        runId,
        ok: false,
        purpose,
        state: finalState,
        sessionId: observedSessionId ?? null,
        error,
        durationMs,
        summary: error.slice(0, 400),
        submitted: tokenCtx.submitted,
        ...(issue ? { environmentIssue: issue, retryServer } : {}),
        ...(failedUsage ? { usage: failedUsage } : {}),
      },
      options.sliceId ?? null,
    );
    return { runId, agentId, ok: false, output: "", sessionId: observedSessionId, error, durationMs };
  }

  private async applyResultBlock(ctx: RunTokenContext, block: RunResultBlock): Promise<void> {
    if (block.progress) {
      this.board.appendEvent(
        ctx.agentId,
        "run.progress",
        { runId: ctx.runId, text: block.progress },
        ctx.itemId,
      );
    }
    if (ctx.purpose === "review" || ctx.purpose === "self_check") return;
    if (ctx.itemId && block.artifacts) {
      for (const art of block.artifacts) {
        this.board.addArtifact({
          itemId: ctx.itemId,
          actor: ctx.agentId,
          title: art.title,
          kind: art.kind ?? "note",
          body: art.body,
          path: art.path,
          runId: ctx.runId,
        });
      }
    }
    if (ctx.itemId && block.subtasks) {
      const autoApprove = this.shouldAutoApproveSubtasks?.() ?? false;
      for (const sub of block.subtasks) {
        this.board.createSubtask(ctx.itemId, ctx.agentId, sub.title, sub.body ?? "", { autoApprove });
      }
    }
    if (block.mail) {
      for (const mail of block.mail) {
        this.board.sendMail({
          from: ctx.agentId,
          to: mail.to,
          subject: mail.subject,
          body: mail.body,
          refItemId: ctx.itemId,
          hop: ctx.hop + 1,
        });
      }
    }
    if (ctx.itemId && block.block && !ctx.blocked) {
      ctx.blocked = true;
      this.board.flagBlocked(ctx.itemId, ctx.agentId, block.block);
    }
    if (ctx.itemId && block.submit && !ctx.submitted) {
      await this.onSubmit?.(ctx, block.submit);
    }
  }
}
