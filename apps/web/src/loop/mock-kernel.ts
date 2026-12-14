import { PRODUCT_LABEL } from "../lib/labels";
/**
 * Each page owns an isolated simulation. Task titles select timeout, missing-submit,
 * subtask and conflict scenarios; review titles select rejection and escalation.
 * The tick URL parameter controls the duration of each scripted step.
 */

import {
  defaultKeelNodeFields,
  keelPayloadFromNode,
  readFileOverlaps,
  readKeelNodeFields,
  readWorkingFiles,
  validateKeelNodeLinks,
  type AgentDescriptor,
  type AutonomyConfig,
  type BoardItem,
  type BudgetLimits,
  type BudgetSnapshot,
  type FileOverlap,
  type ItemAutonomy,
  type KeelNodeMeta,
  type LedgerEvent,
  type PeerReviewVerdict,
  type RecommendCandidate,
  type RecommendResult,
  type RunPurpose,
  type RunUsage,
  type SecretaryBriefing,
  type WorkingFile,
  type WorkingFiles,
  type WorktreeConfig,
} from "@keel/shared";

/** The file every 「撞车」 card in the mock touches, so two of them overlap. */
const SHARED_FILE = "apps/web/src/lib/api.ts";
import type { ArtifactKind, ResultBlock, RunDetail, RunState, RunSummary } from "../lib/loop-types";
import { DEFAULT_TIMEOUT_MS } from "../lib/loop-types";

const HUMAN = "human-owner";
const SECRETARY = "tianqing-secretary";

interface RunArtifact {
  title: string;
  kind: ArtifactKind;
  body?: string;
}

interface RunProgress {
  seq: number;
  text: string;
  at: string;
}

interface MockRun {
  runId: string;
  agentId: string;
  /** Null for a swarm offer: it is about the whole blackboard, not one card. */
  itemId: string | null;
  purpose: RunPurpose;
  state: RunState;
  queuedAt: string;
  startedAt: string | null;
  endedAt: string | null;
  output: string[];
  progress: RunProgress[];
  artifacts: RunArtifact[];

  artifactIds: string[];
  resultBlock: ResultBlock | null;
  summary: string;
  submitted: boolean;
  error?: string;
  usage?: RunUsage;
  timers: Array<ReturnType<typeof setTimeout>>;
  /** Review comment this run is answering, if it is a re-run. */
  answering?: string;
  /** Swarm offer: the cards on offer, and the one this member will go for. */
  offer?: { itemIds: string[]; want: string | null };
}

interface CardSettings {
  skipReview: boolean;
  timeoutMs: number;
}

interface MockWorktree {
  branch: string;
  path: string;
  baseBranch: string;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,

    readonly code?: string,
    readonly extra?: Record<string, unknown>,
  ) {
    super(message);
  }
}

function now(): string {
  return new Date().toISOString();
}

function param(name: string): string | null {
  return typeof window === "undefined" ? null : new URLSearchParams(window.location.search).get(name);
}

function tickFromUrl(): number {
  const raw = param("tick");
  const n = raw ? Number(raw) : NaN;
  return Number.isFinite(n) && n >= 20 ? n : 1200;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function hex(n: number): string {
  let out = "";
  while (out.length < n) out += Math.floor(Math.random() * 16).toString(16);
  return out;
}

export class MockKernel {
  private items = new Map<string, BoardItem>();
  private nodes = new Map<string, KeelNodeMeta>();
  private events: LedgerEvent[] = [];
  private briefings: SecretaryBriefing[] = [];
  private runs = new Map<string, MockRun>();
  private settings = new Map<string, CardSettings>();
  /** Per member: the run it is on, and the ones waiting behind it. */
  private active = new Map<string, string>();
  private queues = new Map<string, string[]>();
  private listeners = new Set<(event: LedgerEvent) => void>();
  private counter = 0;
  readonly tick = tickFromUrl();
  readonly legacy = param("legacy") === "1";

  readonly noM6 = param("m6") === "0";
  private readonly brain = param("brain");

  private autonomy: AutonomyConfig = {
    // Like the kernel: autonomy is off until the human turns it on (or `&autonomy=on`).
    enabled: param("autonomy") === "on",
    defaultSelfClaim: false,
    defaultReview: "human",
    autoApproveSubtasks: false,
    maxRejectionsBeforeEscalate: 2,
    escalationWaitMs: 30 * 60_000,
    // The kernel waits 30 s between offers to one member; the mock scales it to the tick so it is watchable.
    swarmCooldownMs: this.tick * 6,

    swarmReofferMs: this.tick * 30,
    swarmOfferTimeoutMs: 60_000,

    secretaryBrainAgentId: this.brain === "off" ? null : "pi-secretary",
    secretaryBrainTimeoutMs: 60_000,
    conflictEscalation: ["human"],
    preReviewCheck: false,
    reviewerCostRank: [],
    keyReviewer: null,
    acceptanceFallbackAgents: ["codex-member", "claude-member"],
    reviewSpotCheckRate: 0,
    selfCheckAdapters: ["pi-cli"],
    claimMode: "race",
    bidWindowMs: 60_000,
    maxOpenCardsPerMember: 0,
    memberProfileBrief: "",
  };
  private worktreeConfig: WorktreeConfig = { enabled: true, baseDir: null, keepOnDone: false, targetBranch: "main", commitMessageTemplate: "chore: {title}（keel {itemId}）" };
  private budgetLimits: BudgetLimits = { maxTokens: null, maxCostUsd: null, maxRuns: null, maxWallMs: null };
  private budgetStartedAt = Date.now();
  private budgetNotified = false;
  private worktrees = new Map<string, MockWorktree>();
  private lastOffer = new Map<string, { at: number; key: string }>();
  private swarmTimer: ReturnType<typeof setTimeout> | null = null;

  private agents: AgentDescriptor[] = [
    { id: "claude-member", name: "Claude", adapter: "claude-cli", role: "member", capabilities: ["代码", "文档", "审核"], status: "idle" },
    { id: "codex-member", name: "Codex", adapter: "codex-cli", role: "member", capabilities: ["代码", "测试"], status: "idle" },
    { id: "dsh-member", name: "DeepSeek", adapter: "dsh-cli", role: "member", capabilities: ["文档", "测试"], status: "idle" },
    { id: SECRETARY, name: PRODUCT_LABEL.assistant, adapter: "mock", role: "secretary", capabilities: ["整理", "提醒"], status: "idle" },
    { id: "pi-secretary", name: "Pi 调度助手", adapter: "pi-cli", role: "secretary", capabilities: ["推荐"], status: "idle" },
  ];

  constructor() {
    // `&reviewer=1`: a member we have no short name for, like the real kernel's `mock-reviewer`; the web must show its registered name.
    if (param("reviewer") === "1") this.agents.push({ id: "mock-reviewer", name: "审核员", adapter: "mock", role: "member", capabilities: ["审核"], status: "idle" });
    this.seed();
  }

  /* ───────── plumbing ───────── */

  private nextId(prefix: string): string {
    this.counter += 1;
    return `${prefix}_mock${this.counter.toString(36)}`;
  }

  subscribe(listener: (event: LedgerEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private append(actor: string, kind: string, payload: Record<string, unknown>, refId: string | null): LedgerEvent {
    const event = { seq: this.events.length + 1, id: this.nextId("evt"), at: now(), actor, kind, refId, payload } as LedgerEvent;
    this.events.push(event);
    // Like SSE: delivered after the request that caused it has returned.
    setTimeout(() => {
      for (const listener of this.listeners) listener(event);
    }, 0);
    return event;
  }

  private card(input: {
    title: string;
    summary?: string;
    zone?: string;
    kind?: string;
    author?: string;
    payload?: Record<string, unknown>;
    status?: BoardItem["status"];
    /** The ledger event to file instead of `item.created` (a divergence files `divergence.opened`). */
    event?: { kind: string; payload: Record<string, unknown> };
  }): BoardItem {
    const at = now();
    const item: BoardItem = {
      id: this.nextId("item"),
      zone: input.zone ?? "tasks",
      kind: input.kind ?? "task",
      title: input.title,
      summary: input.summary ?? "",
      author: input.author ?? HUMAN,
      owner: null,
      ownerState: "idle",
      status: input.status ?? "active",
      filePath: null,
      supersededBy: null,
      payload: input.payload ?? {},
      createdAt: at,
      updatedAt: at,
    };
    const raw = item.payload.keel ?? (item.kind === "milestone" ? {} : null);
    const node = raw === null ? null : this.prepareNode(item, raw);
    this.items.set(item.id, item);
    if (input.event) this.append(item.author, input.event.kind, input.event.payload, item.id);
    else this.append(item.author, item.zone === "intent" ? "intent.set" : "item.created", { zone: item.zone, kind: item.kind, title: item.title }, item.id);
    if (node) this.recordNode(item.id, node, item.author);
    return item;
  }

  private prepareNode(item: BoardItem, raw: unknown, base?: KeelNodeMeta): KeelNodeMeta {
    const { fields, issues } = readKeelNodeFields(raw);
    const node = { ...defaultKeelNodeFields(item.kind), ...base, ...fields, itemId: item.id, updatedAt: now() };
    const issue = issues[0] ?? validateKeelNodeLinks(node, (id) => id === item.id || this.items.has(id), (id) => this.nodes.get(id)?.parentId ?? null);
    if (issue) throw new HttpError(400, `Invalid keel field: ${issue.field}`, issue.code);
    return node;
  }

  private recordNode(itemId: string, after: KeelNodeMeta | null, actor = HUMAN): KeelNodeMeta | null {
    const before = this.nodes.get(itemId) ?? null;
    if (before && after && Object.entries(after).every(([key, value]) =>
      key === "updatedAt" || before[key as keyof KeelNodeMeta] === value)) return before;
    if (after) this.nodes.set(itemId, after);
    else if (before) this.nodes.delete(itemId);
    else return null;
    if (!this.legacy) this.append(actor, after ? "keel.node.set" : "keel.node.removed", { itemId, before, after }, itemId);
    return after;
  }

  private update(itemId: string, patch: Partial<BoardItem>): BoardItem {
    const item = { ...this.items.get(itemId)!, ...patch, updatedAt: now() };
    this.items.set(itemId, item);
    return item;
  }

  private amendPayload(itemId: string, actor: string, patch: Record<string, unknown>, reason: string): BoardItem {
    const item = this.items.get(itemId)!;
    const next = this.update(itemId, { payload: { ...item.payload, ...patch } });
    this.append(actor, "item.amended", { reason, changes: patch }, itemId);
    return next;
  }

  private seed(): void {
    this.card({ zone: "intent", kind: "intent", title: "任务协作演示", summary: "演示任务分配、运行、提交和审核。移除地址参数 ?loop=mock 可返回项目。" });
    const p2 = this.card({ title: "网页闭环", kind: "milestone", payload: { keel: { kind: "milestone", order: 1, tag: "" } } });
    const p3 = this.card({ title: "真实演练", kind: "milestone", payload: { keel: { kind: "milestone", order: 2, tag: "" } } });
    const done = this.card({ title: "接口草案", summary: "定义任务分配和审核接口。", payload: { keel: { parent: p2.id, order: 1 } } });
    this.update(done.id, { status: "resolved", ownerState: "done" });
    this.append(HUMAN, "item.amended", { reason: "seed", changes: { status: "resolved" } }, done.id);
    this.card({ title: "运行记录面板", summary: "在任务详情中查看运行记录、输出和产出。", payload: { keel: { parent: p2.id, order: 2 } } });
    this.card({ title: "验证成员任务执行", summary: "运行成员并查看任务执行结果。", payload: { keel: { parent: p3.id, order: 1 } } });
  }

  /* ───────── autonomy helpers ───────── */

  private autonomyOf(item: BoardItem): { selfClaim: boolean; review: "human" | "peer" | "none"; reviewer?: string; useWorktree: boolean } {
    const raw = (item.payload.autonomy && typeof item.payload.autonomy === "object" ? item.payload.autonomy : {}) as ItemAutonomy;
    const review = raw.review === "human" || raw.review === "peer" || raw.review === "none" ? raw.review : item.payload.skipReview === true ? "none" : this.autonomy.defaultReview;
    return {
      selfClaim: typeof raw.selfClaim === "boolean" ? raw.selfClaim : this.autonomy.defaultSelfClaim,
      review,
      reviewer: typeof raw.reviewer === "string" && raw.reviewer ? raw.reviewer : undefined,
      useWorktree: typeof raw.useWorktree === "boolean" ? raw.useWorktree : true,
    };
  }

  private members(): AgentDescriptor[] {
    return this.agents.filter((a) => a.role === "member");
  }

  private busy(agentId: string): number {
    return (this.active.has(agentId) ? 1 : 0) + (this.queues.get(agentId)?.length ?? 0);
  }

  /* ───────── budget ───────── */

  private budgetSnapshot(): BudgetSnapshot {
    let tokens = 0;
    let costUsd = 0;
    let runs = 0;
    for (const run of this.runs.values()) {
      if (Date.parse(run.queuedAt) < this.budgetStartedAt || run.purpose === "recommend") continue;
      runs += 1;
      tokens += (run.usage?.inputTokens ?? 0) + (run.usage?.outputTokens ?? 0) + (run.usage?.cacheCreationTokens ?? 0);
      costUsd += run.usage?.totalCostUsd ?? 0;
    }
    const used = { tokens, costUsd: Number(costUsd.toFixed(6)), runs, wallMs: Date.now() - this.budgetStartedAt };
    const l = this.budgetLimits;
    // Same order and wording as the kernel's BudgetService.
    const reason =
      typeof l.maxTokens === "number" && used.tokens >= l.maxTokens
        ? `Token budget exhausted (${used.tokens} / ${l.maxTokens})`
        : typeof l.maxCostUsd === "number" && used.costUsd >= l.maxCostUsd
          ? `Cost budget exhausted ($${used.costUsd.toFixed(4)} / $${l.maxCostUsd.toFixed(4)})`
          : typeof l.maxRuns === "number" && used.runs >= l.maxRuns
            ? `Run count budget exhausted (${used.runs} / ${l.maxRuns})`
            : typeof l.maxWallMs === "number" && used.wallMs >= l.maxWallMs
              ? `Wall time budget exhausted (${used.wallMs}ms / ${l.maxWallMs}ms)`
              : null;
    return { limits: { ...l }, used, exhausted: reason !== null, exhaustedReason: reason, startedAt: new Date(this.budgetStartedAt).toISOString() };
  }

  /** Like `assertWithinBudget`: the first refusal files `budget.exhausted`, every refusal is a 409. */
  private assertBudget(): void {
    const snap = this.budgetSnapshot();
    if (!snap.exhausted) return;
    if (!this.budgetNotified) {
      this.budgetNotified = true;
      this.append(SECRETARY, "budget.exhausted", { limits: snap.limits, used: snap.used, reason: snap.exhaustedReason }, null);
      // The kernel's secretary files it as a highlight with no card and the English reason as the summary.
      this.brief("highlight.flagged", "", "项目预算已耗尽，已暂停派发新运行", snap.exhaustedReason ?? "达到预算上限，如需继续请调整预算设置。");
    }
    throw new HttpError(409, snap.exhaustedReason ?? "Budget exhausted", "BUDGET_EXHAUSTED");
  }

  /* ───────── runs ───────── */

  private isLeaf(item: BoardItem): boolean {
    if (item.kind === "milestone" || this.nodes.get(item.id)?.spineKind === "milestone") return false;
    for (const other of this.items.values()) {
      if (other.zone !== "tasks" || other.status === "superseded" || other.status === "archived") continue;
      if (this.nodes.get(other.id)?.parentId === item.id) return false;
    }
    return true;
  }

  /** A member run on the card. A secretary's `recommend` call on it is not one (it must not block assigning). */
  private liveRunOf(itemId: string): MockRun | undefined {
    for (const run of this.runs.values()) if (run.itemId === itemId && run.purpose !== "recommend" && (run.state === "queued" || run.state === "running")) return run;
    return undefined;
  }

  /** Queue or start a run for `agentId`. Every purpose but a recommendation counts against the budget. */
  private launch(itemId: string | null, agentId: string, opts: { answering?: string; purpose?: RunPurpose; offer?: MockRun["offer"] } = {}): MockRun {
    const purpose = opts.purpose ?? "task";
    if (purpose !== "recommend") this.assertBudget();
    const run: MockRun = {
      runId: this.nextId("run"),
      agentId,
      itemId,
      purpose,
      state: "queued",
      queuedAt: now(),
      startedAt: null,
      endedAt: null,
      output: [],
      progress: [],
      artifacts: [],
      artifactIds: [],
      resultBlock: null,
      summary: "",
      submitted: false,
      timers: [],
      answering: opts.answering,
      offer: opts.offer,
    };
    this.runs.set(run.runId, run);
    if (this.active.has(agentId)) {
      this.queues.set(agentId, [...(this.queues.get(agentId) ?? []), run.runId]);
      this.append(agentId, "run.queued", { runId: run.runId, itemId, sliceId: itemId, purpose, position: this.queues.get(agentId)!.length }, itemId);
    } else {
      this.start(run);
    }
    return run;
  }

  private start(run: MockRun): void {
    run.state = "running";
    run.startedAt = now();
    this.active.set(run.agentId, run.runId);
    if (run.itemId && run.purpose === "task") this.update(run.itemId, { owner: run.agentId, ownerState: "editing" });
    this.append(run.agentId, "run.started", { runId: run.runId, itemId: run.itemId, sliceId: run.itemId, purpose: run.purpose, reads: { intentId: this.intentId(), sliceId: run.itemId, divergenceIds: [], inboxSeqs: [] } }, run.itemId);
    if (run.itemId && run.purpose === "task") this.ensureWorktree(this.items.get(run.itemId)!);
    if (run.purpose === "review") this.reviewScript(run);
    else if (run.purpose === "swarm_offer") this.offerScript(run);
    else this.script(run);
  }

  private intentId(): string | null {
    for (const item of this.items.values()) if (item.zone === "intent" && item.status === "active") return item.id;
    return null;
  }

  private at(run: MockRun, steps: number, fn: () => void): void {
    run.timers.push(setTimeout(() => run.state === "running" && fn(), steps * this.tick));
  }

  private script(run: MockRun): void {
    const item = this.items.get(run.itemId!)!;
    const settings = this.settings.get(item.id) ?? { skipReview: item.payload.skipReview === true, timeoutMs: DEFAULT_TIMEOUT_MS };
    const title = item.title;

    if (title.includes("超时")) {
      this.at(run, 0.5, () => this.progress(run, "正在读取代码"));
      // The real default is 3 hours; the mock caps it so the timeout is watchable.
      run.timers.push(setTimeout(() => run.state === "running" && this.finish(run, { ok: false, error: `超时（${Math.round(settings.timeoutMs / 60000)} 分钟上限，模拟里提前触发）` }), Math.min(settings.timeoutMs, this.tick * 4)));
      return;
    }

    this.at(run, 1, () => this.progress(run, run.answering ? `按审核意见修改：${run.answering}` : "正在读取任务和相关资料"));
    if (title.includes("受阻")) {
      this.at(run, 2, () => {
        this.update(item.id, { ownerState: "waiting" });
        this.append(run.agentId, "task.blocked", { runId: run.runId, reason: "需要先定接口返回体" }, item.id);
        this.brief("task.blocked", item.id, `卡住了：${title}`, "请先确认接口返回格式，再继续执行任务。");

        this.finish(run, { ok: true, submitted: false, blocked: true });
      });
      return;
    }
    if (title.includes("子任务")) {
      this.at(run, 1.5, () => {

        const sub = this.card({
          title: `${title} · 补测试`,
          summary: "由成员创建的子任务。",
          author: run.agentId,
          payload: { needsApproval: !this.autonomy.autoApproveSubtasks, keel: { parent: item.id, kind: "task" }, links: { derivedFrom: [item.id] } },
        });
        this.output(run, this.autonomy.autoApproveSubtasks ? `建了子任务「${sub.title}」` : `建了子任务「${sub.title}」，等你确认`);
      });
    }
    this.at(run, 1.5, () => this.touchFiles(run, true));
    this.at(run, 2, () => {
      this.progress(run, "已完成修改，正在运行测试");
      this.artifact(run, { title: "改动摘要", kind: "diff", body: `--- a/apps/web/src/${item.id}.ts\n+++ b/apps/web/src/${item.id}.ts\n@@\n-// TODO\n+export const done = true;` });
    });
    if (title.includes("不提交")) {
      this.at(run, 3, () => {
        this.output(run, "运行已结束，但未提交结果。");
        this.finish(run, { ok: true, submitted: false });
      });
      return;
    }
    this.at(run, 3, () => {
      this.artifact(run, { title: "测试结果", kind: "test", body: "12 passed, 0 failed" });
      const summary = run.answering ? `已按意见改好：${run.answering}` : `「${title}」已完成，测试通过。`;
      run.resultBlock = { submit: summary, artifacts: run.artifacts.map(({ title, kind }) => ({ title, kind })) };
      this.output(run, "```keel-result\n" + JSON.stringify(run.resultBlock, null, 2) + "\n```");
      this.submit(run, summary, settings.skipReview);
    });
  }

  private output(run: MockRun, text: string): void {
    run.output.push(text);
  }

  private progress(run: MockRun, text: string): void {
    this.output(run, `› ${text}`);
    run.summary = text;
    const event = this.append(run.agentId, "run.progress", { runId: run.runId, text }, run.itemId);
    run.progress.push({ seq: event.seq, text, at: event.at });
  }

  /** Like the kernel draft: an artifact is a card in the artifacts zone, linked back to the task and the run. */
  private artifact(run: MockRun, artifact: RunArtifact): void {
    run.artifacts.push(artifact);
    this.output(run, `交产物：${artifact.title}`);
    const card = this.card({
      zone: "artifacts",
      kind: artifact.kind,
      title: artifact.title,
      summary: artifact.body ?? "",
      author: run.agentId,
      payload: { artifactKind: artifact.kind, body: artifact.body ?? null, runId: run.runId, links: { derivedFrom: [run.itemId] } },
    });
    run.artifactIds.push(card.id);
    this.append(run.agentId, "artifact.added", { artifactId: card.id, title: artifact.title, kind: artifact.kind, path: null, runId: run.runId }, run.itemId);
  }

  private submit(run: MockRun, summary: string, skipReview: boolean): void {
    const itemId = run.itemId!;
    run.summary = summary;
    run.submitted = true;
    const item = this.items.get(itemId)!;
    const at = now();
    const payload: Record<string, unknown> = { ...item.payload, lastSubmission: { by: run.agentId, summary, runId: run.runId, at } };
    if (skipReview) {
      payload.lastReview = { verdict: "approve", comment: "skipReview enabled", by: "auto", at };
      this.update(itemId, { status: "resolved", owner: null, ownerState: "done", payload });
      this.append(run.agentId, "item.submitted", { runId: run.runId, summary, skipReview: true }, itemId);

      this.append(HUMAN, "owner.released", { previousOwner: run.agentId, nextState: "done" }, itemId);
      this.append(HUMAN, "item.reviewed", { verdict: "approve", comment: "skipReview enabled", auto: true }, itemId);
      this.finish(run, { ok: true, submitted: true });
      // Like the kernel's handleSubmission: nothing to review, merge straight away.
      this.mergeWorktree(this.items.get(itemId)!);
      return;
    }
    this.update(itemId, { ownerState: "reviewing", payload });
    this.append(run.agentId, "item.submitted", { runId: run.runId, summary, skipReview: false }, itemId);
    this.finish(run, { ok: true, submitted: true });
    if (this.autonomyOf(item).review === "peer") this.requestPeerReview(itemId, run.agentId, summary);
  }

  private finish(run: MockRun, result: { ok: boolean; submitted?: boolean; blocked?: boolean; error?: string }): void {
    for (const t of run.timers) clearTimeout(t);
    run.timers = [];
    run.endedAt = now();
    // Review and offer runs are not asked to submit; ending is finishing.
    run.state = !result.ok ? "failed" : result.submitted || result.blocked || run.purpose !== "task" ? "finished" : "unsubmitted";
    run.error = result.error;
    if (result.error) run.summary = result.error;
    if (run.itemId && run.purpose === "task" && this.items.get(run.itemId)?.payload.workingFiles) this.touchFiles(run, false);

    const outputTokens = 120 * run.output.length;
    run.usage =
      run.agentId === "claude-member"
        ? { inputTokens: 12, cachedInputTokens: 48_000, cacheCreationTokens: 2_400, outputTokens, totalCostUsd: 0.0412 }
        : { inputTokens: run.purpose === "task" ? 52_000 : 9_000, cachedInputTokens: 40_000, outputTokens };

    this.append(
      run.agentId,
      "run.finished",
      { runId: run.runId, itemId: run.itemId, purpose: run.purpose, ok: result.ok, state: run.state, submitted: Boolean(result.submitted), summary: run.summary.slice(0, 200), error: result.error, durationMs: this.duration(run), usage: run.usage },
      run.itemId,
    );
    this.release(run.agentId, run.runId);
    this.scheduleSwarm();
  }

  /** The member is free again: start whoever was waiting. */
  private release(agentId: string, runId: string): void {
    if (this.active.get(agentId) === runId) this.active.delete(agentId);
    const queue = this.queues.get(agentId) ?? [];
    const next = queue.shift();
    this.queues.set(agentId, queue);
    if (next && !this.active.has(agentId)) {
      const run = this.runs.get(next);
      if (run) this.start(run);
    }
  }

  private duration(run: MockRun): number | null {
    if (!run.startedAt) return null;
    return Date.parse(run.endedAt ?? now()) - Date.parse(run.startedAt);
  }

  private brief(triggerKind: SecretaryBriefing["triggerKind"], refItemId: string, headline: string, summary: string): void {
    const trigger = this.events.at(-1)!;
    const briefing: SecretaryBriefing = {
      id: this.nextId("brief"),
      triggerEventSeq: trigger.seq,
      triggerKind,
      refItemId,
      headline,
      summary,
      suggestedActions: triggerKind === "divergence.opened" ? ["adopt", "debate", "override_experiment"] : [],
      status: "open",
      createdAt: now(),
    };
    this.briefings.push(briefing);
    this.append(SECRETARY, "briefing.created", { briefingId: briefing.id, headline }, refItemId);
  }

  private summaryOf(run: MockRun): RunSummary {
    return {
      runId: run.runId,
      agentId: run.agentId,
      itemId: run.itemId,
      purpose: run.purpose,
      state: run.state,
      startedAt: run.startedAt ?? run.queuedAt,
      finishedAt: run.endedAt,
      durationMs: this.duration(run),
      summary: run.summary || null,
      error: run.error ?? null,
      submitted: run.submitted,
      usage: run.usage ?? null,
    };
  }



  /** Files the run has changed in its working copy; a 「撞车」 card also touches a file every such card shares. */
  private touchFiles(run: MockRun, live: boolean): void {
    const item = this.items.get(run.itemId!);
    if (!item || !this.worktrees.has(item.id)) return;
    const files: WorkingFile[] = [{ path: `apps/web/src/${item.id}.ts`, change: "added" }];
    if (item.title.includes("撞车")) files.push({ path: SHARED_FILE, change: "modified" });
    const workingFiles: WorkingFiles = { files, live, updatedAt: now(), runId: run.runId };
    this.amendPayload(item.id, SECRETARY, { workingFiles }, "files:changed");
    this.recomputeOverlaps();
  }

  /** Open cards that changed the same files point at each other; a pair that newly overlaps gets one heads-up. */
  private recomputeOverlaps(): void {
    const open = [...this.items.values()].filter((i) => i.status === "active" && readWorkingFiles(i)?.files.length);
    for (const item of open) {
      const mine = new Set(readWorkingFiles(item)!.files.map((f) => f.path));
      const overlaps: FileOverlap[] = open
        .filter((other) => other.id !== item.id)
        .map((other) => ({ itemId: other.id, title: other.title, files: readWorkingFiles(other)!.files.map((f) => f.path).filter((p) => mine.has(p)) }))
        .filter((o) => o.files.length > 0);
      const before = readFileOverlaps(item);
      if (JSON.stringify(before) === JSON.stringify(overlaps)) continue;
      this.amendPayload(item.id, SECRETARY, { fileOverlaps: overlaps }, "files:overlap");
      for (const o of overlaps) {
        if (before.some((b) => b.itemId === o.itemId)) continue;
        const note = `和「${o.title}」都改了 ${o.files.join("、")}，合并时可能冲突。`;
        this.append(SECRETARY, "highlight.flagged", { title: item.title, note }, item.id);
        this.brief("highlight.flagged", item.id, `可能和「${o.title}」撞车`, note);
      }
    }
  }

  private fileDiff(itemId: string, path: string | null): { status: number; body: unknown } {
    const item = this.items.get(itemId);
    if (!item) throw new HttpError(400, `Board item not found: ${itemId}`, "ITEM_NOT_FOUND");
    const file = readWorkingFiles(item)?.files.find((f) => f.path === path);
    if (!file) return { status: 404, body: { error: `File not changed on this card: ${path}`, code: "FILE_NOT_CHANGED" } };
    const diff = file.change === "added"
      ? `--- /dev/null\n+++ b/${file.path}\n@@ -0,0 +1,2 @@\n+// ${item.title}\n+export const done = true;`
      : `--- a/${file.path}\n+++ b/${file.path}\n@@ -10,3 +10,4 @@\n const base = "/api";\n-export const timeoutMs = 5000;\n+export const timeoutMs = 8000;\n+// ${item.title}`;
    return { status: 200, body: { path: file.path, diff } };
  }

  private ensureWorktree(item: BoardItem): void {
    if (!this.worktreeConfig.enabled || !this.autonomyOf(item).useWorktree || this.worktrees.has(item.id)) return;
    const wt = { branch: `keel/${item.id}`, path: `../Keel-worktrees/${item.id}`, baseBranch: this.worktreeConfig.targetBranch ?? "main" };
    this.worktrees.set(item.id, wt);
    this.append(SECRETARY, "worktree.created", { itemId: item.id, branch: wt.branch, path: wt.path, baseBranch: wt.baseBranch }, item.id);
  }

  /** Like `mergeWorktree`: a 「冲突」 card conflicts, blocks, and opens a divergence; anything else merges and is cleaned up. */
  private mergeWorktree(item: BoardItem): { ok: boolean; conflict?: boolean; conflictFiles?: string[] } {
    const wt = this.worktrees.get(item.id);
    if (!wt) return { ok: true };
    if (item.title.includes("冲突")) {
      const conflictFiles = ["apps/web/src/styles.css", `apps/web/src/${item.id}.ts`];
      const files = conflictFiles.join(", ");
      this.append(SECRETARY, "worktree.conflict", { itemId: item.id, branch: wt.branch, targetBranch: wt.baseBranch, conflictFiles }, item.id);
      this.update(item.id, { ownerState: "waiting" });
      this.append(SECRETARY, "task.blocked", { title: item.title, reason: `合并分支 ${wt.branch} 到 ${wt.baseBranch} 发生冲突：${files}` }, item.id);
      this.openDivergence(
        SECRETARY,
        `工作副本合并冲突：${item.title}`,
        `分支 ${wt.branch} 合并到 ${wt.baseBranch} 冲突，涉及文件：${files}。工作副本已保留在 ${wt.path}。`,
        [
          { id: "opt-manual", proposedBy: SECRETARY, label: "人工解决冲突后合并", rationale: `在 ${wt.path} 中手工解决冲突并合并分支 ${wt.branch}` },
          { id: "opt-rework", proposedBy: SECRETARY, label: "让成员基于最新主分支重做", rationale: `保留当前改动参考，通知原成员基于 ${wt.baseBranch} 重新整合` },
        ],
        { refItemId: item.id, reason: "worktree_merge_conflict", conflictFiles, worktreePath: wt.path, branch: wt.branch },
      );
      return { ok: false, conflict: true, conflictFiles };
    }
    const filesChanged = [`apps/web/src/${item.id}.ts`, `apps/web/e2e/${item.id}.spec.ts`, "apps/web/src/styles.css"];
    this.append(SECRETARY, "worktree.merged", { itemId: item.id, branch: wt.branch, targetBranch: wt.baseBranch, commitSha: hex(40), filesChanged }, item.id);
    if (item.payload.workingFiles) {
      this.amendPayload(item.id, SECRETARY, { workingFiles: undefined, fileOverlaps: [] }, "files:merged");
      this.recomputeOverlaps();
    }
    if (!this.worktreeConfig.keepOnDone) {
      this.worktrees.delete(item.id);
      this.append(SECRETARY, "worktree.removed", { itemId: item.id, branch: wt.branch, path: wt.path, reason: "merged" }, item.id);
    }
    return { ok: true };
  }

  private openDivergence(actor: string, topic: string, summary: string, options: Array<{ id: string; proposedBy: string; label: string; rationale: string }>, extra: Record<string, unknown>): BoardItem {
    const refItemId = extra.refItemId as string;
    const d = this.card({
      zone: "divergences",
      kind: "divergence",
      title: topic,
      summary,
      author: actor,
      payload: { topic, options, ...extra, links: { derivedFrom: [refItemId] } },
      event: { kind: "divergence.opened", payload: { topic, summary, options } },
    });
    this.brief("divergence.opened", d.id, `分歧：${topic}`, summary);
    return d;
  }



  private pickReviewer(authorId: string, preferred?: string): AgentDescriptor | null {
    const members = this.members().filter((m) => m.id !== authorId);
    if (members.length === 0) return null;
    const explicit = preferred ? members.find((m) => m.id === preferred) : undefined;
    if (explicit) return explicit;
    const author = this.agents.find((a) => a.id === authorId);
    const other = members.filter((m) => m.adapter !== author?.adapter);
    return [...(other.length ? other : members)].sort((a, b) => this.busy(a.id) - this.busy(b.id))[0]!;
  }

  private requestPeerReview(itemId: string, authorId: string, summary: string): void {
    const item = this.items.get(itemId)!;
    if (this.budgetSnapshot().exhausted) {
      const note = `预算已耗尽，无法发起交叉审核，请人工审核「${item.title}」。`;
      this.append(SECRETARY, "highlight.flagged", { title: item.title, note }, itemId);
      this.brief("highlight.flagged", itemId, `发现：${item.title}`, note);
      return;
    }
    const reviewer = this.pickReviewer(authorId, this.autonomyOf(item).reviewer);
    if (!reviewer) return;
    const run = this.launch(itemId, reviewer.id, { purpose: "review" });
    this.output(run, `审核 ${authorId} 的提交：${summary}`);
    this.append(SECRETARY, "review.requested", { itemId, reviewerId: reviewer.id, authorId, runId: run.runId }, itemId);
  }

  private reviewScript(run: MockRun): void {
    const itemId = run.itemId!;
    this.at(run, 0.8, () => this.progress(run, "读提交摘要、产物和 diff"));
    this.at(run, 2, () => {
      const current = this.items.get(itemId)!;
      if (current.ownerState !== "reviewing") {
        this.output(run, "任务已经不在待审核，什么也不做");
        this.finish(run, { ok: true });
        return;
      }
      const rejections = Number(current.payload.rejectionCount ?? 0);
      let verdict: PeerReviewVerdict = "approve";
      let comment = "改动与测试结果一致，审核通过。";
      if (current.title.includes("无法判断")) {
        verdict = "escalate";
        comment = "两种方案均有依据，请选择后继续。";
      } else if (current.title.includes("交叉审核升级") || (current.title.includes("交叉审核退回") && rejections === 0)) {
        verdict = "changes";
        comment = rejections === 0 ? "缺少空输入测试，补一条再交。" : "空输入的测试还是没覆盖到边界。";
      }
      this.output(run, `keel review ${verdict} "${comment}"`);
      run.summary = verdict === "approve" ? "审核通过" : verdict === "changes" ? `退回：${comment}` : `升级：${comment}`;
      this.peerVerdict(itemId, run.agentId, verdict, comment);
      this.finish(run, { ok: true });
    });
  }

  /** Like `submitPeerReview`: approve merges and resolves; changes sends back (or escalates at the limit); escalate opens a divergence. */
  private peerVerdict(itemId: string, reviewerId: string, verdict: PeerReviewVerdict, comment: string): void {
    const item = this.items.get(itemId)!;
    const prev = Number(item.payload.rejectionCount ?? 0);
    if (verdict === "escalate") {
      this.escalate(item, reviewerId, comment, prev);
      return;
    }
    if (verdict === "approve") {
      if (this.mergeWorktree(item).conflict) return;
      const previousOwner = item.owner;
      this.update(itemId, { status: "resolved", owner: null, ownerState: "done", payload: { ...item.payload, lastReview: { verdict, comment, by: reviewerId, at: now() } } });
      if (previousOwner) this.append(reviewerId, "owner.released", { previousOwner, nextState: "done" }, itemId);
      this.append(reviewerId, "item.reviewed", { verdict, comment, previousOwner, by: reviewerId }, itemId);
      return;
    }
    const next = prev + 1;
    const atLimit = next >= this.autonomy.maxRejectionsBeforeEscalate;
    this.amendPayload(itemId, reviewerId, { rejectionCount: next }, atLimit ? "peer-review:rejection-threshold" : "peer-review:changes");
    if (atLimit) {
      this.escalate(this.items.get(itemId)!, reviewerId, `已连续被退回 ${next} 次（最新意见：${comment || "无补充说明"}），自动升级为分歧等待人类决策。`, next);
      return;
    }
    const current = this.items.get(itemId)!;
    const previousOwner = current.owner;
    this.update(itemId, { ownerState: "editing", payload: { ...current.payload, lastReview: { verdict, comment, by: reviewerId, at: now() } } });
    this.append(reviewerId, "item.reviewed", { verdict, comment, previousOwner, by: reviewerId, rejectionCount: next }, itemId);
    if (previousOwner && !this.budgetSnapshot().exhausted) this.launch(itemId, previousOwner, { answering: comment });
  }

  private escalate(item: BoardItem, reviewerId: string, reason: string, rejectionCount: number): void {
    const authorId = item.owner ?? "member";
    const lastSubmission = item.payload.lastSubmission as { summary?: string } | undefined;
    this.openDivergence(
      reviewerId,
      `审核升级：${item.title}`,
      reason,
      [
        { id: "opt-accept", proposedBy: authorId, label: `采纳 ${authorId} 当前提交`, rationale: lastSubmission?.summary ?? "按原提交方案通过" },
        { id: "opt-revise", proposedBy: reviewerId, label: `按 ${reviewerId} 审核意见修改`, rationale: reason },
      ],
      { refItemId: item.id, reason: "peer_review_escalated", rejectionCount, reviewerId },
    );
  }



  private claimable(): BoardItem[] {
    return [...this.items.values()].filter(
      (i) => i.zone === "tasks" && i.status === "active" && !i.owner && i.payload.needsApproval !== true && this.isLeaf(i) && !this.liveRunOf(i.id) && this.autonomyOf(i).selfClaim,
    );
  }

  private scheduleSwarm(): void {
    if (!this.autonomy.enabled || this.swarmTimer) return;
    this.swarmTimer = setTimeout(() => {
      this.swarmTimer = null;
      this.triggerSwarm();
    }, Math.max(50, this.tick / 2));
  }

  /** Like `triggerSwarmOffers`: each idle member is offered the claimable cards; what it does is up to it. */
  private triggerSwarm(): void {
    if (!this.autonomy.enabled || this.budgetSnapshot().exhausted) return;
    const cards = this.claimable();
    if (cards.length === 0) return;
    const itemIds = cards.map((c) => c.id);
    const key = [...itemIds].sort().join(",");
    const idle = this.members().filter((m) => this.busy(m.id) === 0);
    idle.forEach((member, index) => {
      const prev = this.lastOffer.get(member.id);
      const since = prev ? Date.now() - prev.at : Infinity;
      if (since < this.autonomy.swarmCooldownMs || (prev?.key === key && since < this.autonomy.swarmReofferMs)) return;
      // What this member will go for: a card that matches what it is good at, else spread over the offer.
      const want = cards.find((c) => member.capabilities.some((cap) => c.title.includes(cap) || c.summary.includes(cap)))?.id ?? itemIds[index % itemIds.length] ?? null;
      let run: MockRun;
      try {
        run = this.launch(null, member.id, { purpose: "swarm_offer", offer: { itemIds, want } });
      } catch {
        return; // the budget ran out mid-loop
      }
      this.lastOffer.set(member.id, { at: Date.now(), key });
      this.append(SECRETARY, "swarm.offered", { agentId: member.id, runId: run.runId, itemIds }, null);
    });
  }

  private offerScript(run: MockRun): void {
    const order = Math.max(0, this.members().findIndex((m) => m.id === run.agentId));
    this.at(run, 0.6, () => this.progress(run, `正在查看项目看板上的 ${run.offer?.itemIds.length ?? 0} 项可认领任务`));
    this.at(run, 1.4 + order * 0.35, () => {
      const want = run.offer?.want ? this.items.get(run.offer.want) : undefined;
      if (!want || want.status !== "active") {
        this.output(run, "暂无适合认领的任务。");
        run.summary = "未认领任务";
        this.finish(run, { ok: true });
        return;
      }
      const agent = this.agents.find((a) => a.id === run.agentId)!;
      const cap = agent.capabilities.find((c) => want.title.includes(c) || want.summary.includes(c));
      const reason = cap ? `具备${cap}能力，适合此任务` : "当前空闲，可负责此任务";
      this.output(run, `keel claim ${want.id} "${reason}"`);
      try {
        this.selfClaim(want.id, run.agentId, reason);
        run.summary = `领了「${want.title}」`;
      } catch (err) {
        this.output(run, `认领失败：${err instanceof Error ? err.message : String(err)}`);
        run.summary = `申请认领「${want.title}」，已由其他成员认领`;
      }
      this.finish(run, { ok: true });
    });
  }

  /** Like `claimItemForAgent` with `self`: a taken card is a contest (and a 409); a won one starts at once. */
  private selfClaim(itemId: string, agentId: string, reason?: string): { item: BoardItem; runId?: string } {
    const item = this.mustItem(itemId);
    if (item.owner && item.owner !== agentId) {
      this.append(agentId, "claim.contested", { itemId, currentOwner: item.owner, reason: reason ?? null }, itemId);
      throw new HttpError(409, `Slice ${itemId} is already owned by ${item.owner} (${item.ownerState}).`, "SLICE_ALREADY_OWNED");
    }
    if (!this.isLeaf(item) || item.status !== "active") throw new HttpError(409, "只有进行中的末级任务能领");
    this.update(itemId, { owner: agentId, ownerState: "editing" });
    this.append(agentId, "owner.claimed", { owner: agentId, state: "editing", self: true, ...(reason ? { reason } : {}) }, itemId);
    const skipReview = this.autonomyOf(item).review === "none";
    this.settings.set(itemId, { skipReview, timeoutMs: typeof item.payload.timeoutMs === "number" ? item.payload.timeoutMs : DEFAULT_TIMEOUT_MS });
    try {
      const run = this.launch(itemId, agentId);
      return { item: this.items.get(itemId)!, runId: run.runId };
    } catch {
      return { item: this.items.get(itemId)! };
    }
  }



  private scoreByRules(item: BoardItem): RecommendCandidate[] {
    const text = `${item.title} ${item.summary}`;
    return this.members()
      .map((agent) => {
        let score = 0.5;
        const reasons: string[] = [];
        const matched = agent.capabilities.filter((cap) => text.includes(cap));
        if (matched.length) {
          score += Math.min(0.25, matched.length * 0.12);
          reasons.push(`匹配能力 ${matched.join("/")}`);
        }
        const busy = this.busy(agent.id);
        if (busy === 0) {
          score += 0.2;
          reasons.push("当前空闲");
        } else {
          score -= Math.min(0.25, busy * 0.1);
          reasons.push(`队列 ${busy}`);
        }
        const done = [...this.runs.values()].filter((r) => r.agentId === agent.id && r.purpose === "task" && r.state === "finished").length;
        if (done) {
          score += Math.min(0.1, done * 0.02);
          reasons.push(`近期完成 ${done} 次`);
        }
        return { agentId: agent.id, score: Number(Math.max(0.05, Math.min(0.99, score)).toFixed(2)), reason: reasons.join("，") || "规则默认排序" };
      })
      .sort((a, b) => b.score - a.score);
  }

  /** The brain's opinion, made up but stable: tests go to Codex, docs to DeepSeek, the rest to Claude. */
  private scoreByBrain(item: BoardItem): RecommendCandidate[] {
    const text = `${item.title} ${item.summary}`;
    const lead = /审核/.test(text) && this.agents.some((a) => a.id === "mock-reviewer") ? "mock-reviewer" : /测试|test/i.test(text) ? "codex-member" : /文档|README|说明/.test(text) ? "dsh-member" : "claude-member";
    const why: Record<string, string> = {
      "claude-member": "具备前端开发能力，最近两次提交均通过审核",
      "codex-member": "适合编写测试，执行效率高，返工较少",
      "dsh-member": "具备文档整理能力，成本较低，当前空闲",
    };
    return this.members()
      .map((m) => ({ agentId: m.id, score: m.id === lead ? 0.86 : this.busy(m.id) ? 0.41 : 0.62, reason: why[m.id] ?? "可负责此任务" }))
      .sort((a, b) => b.score - a.score);
  }

  private async recommend(itemId: string, mode: string | null): Promise<RecommendResult> {
    const item = this.mustItem(itemId);
    const brainId = this.autonomy.secretaryBrainAgentId;
    let result: RecommendResult = { itemId, source: "rule", brainAgentId: brainId, candidates: this.scoreByRules(item) };
    if (mode !== "rule" && brainId) {

      const run: MockRun = {
        runId: this.nextId("run"), agentId: brainId, itemId, purpose: "recommend", state: "running", queuedAt: now(), startedAt: now(), endedAt: null,
        output: [], progress: [], artifacts: [], artifactIds: [], resultBlock: null, summary: "", submitted: false, timers: [],
      };
      this.runs.set(run.runId, run);
      // A local model is slow; `&brain=slow` makes it slow enough to watch the loading state.
      await sleep(this.brain === "slow" ? 25_000 : Math.max(500, this.tick * 2));
      run.endedAt = now();
      if (this.brain === "fail") {
        result = { ...result, candidates: this.scoreByRules(item), fallbackReason: `Secretary brain timed out after ${this.autonomy.secretaryBrainTimeoutMs}ms` };
        run.state = "failed";
        run.error = result.fallbackReason;
        run.summary = result.fallbackReason!;
      } else {
        result = { itemId, source: "llm", brainAgentId: brainId, candidates: this.scoreByBrain(item) };
        run.state = "finished";
        run.output.push(JSON.stringify({ candidates: result.candidates }, null, 2));
        run.summary = `推荐 ${result.candidates.map((c) => c.agentId).join(" > ")}`;
        run.usage = { inputTokens: 1_800, outputTokens: 160 };
      }
    }
    this.append(
      SECRETARY,
      "secretary.recommended",
      { itemId, source: result.source, brainAgentId: result.brainAgentId, ...(result.fallbackReason ? { fallbackReason: result.fallbackReason } : {}), candidates: result.candidates },
      itemId,
    );
    return result;
  }

  /* ───────── routes ───────── */

  private mustItem(itemId: string): BoardItem {
    const item = this.items.get(itemId);

    if (!item) throw new HttpError(400, `Board item not found: ${itemId}`, "ITEM_NOT_FOUND");
    return item;
  }

  private assign(itemId: string, body: Record<string, unknown>) {
    const item = this.mustItem(itemId);
    const agentId = String(body.agentId ?? "");
    if (!this.agents.some((a) => a.id === agentId && a.role === "member")) throw new HttpError(400, `Agent not registered: ${agentId}`, "AGENT_NOT_FOUND");
    if (item.status === "resolved") throw new HttpError(409, "任务已完成，无法再次分配");
    if (item.status !== "active") throw new HttpError(409, "此任务已经不在进行中");
    if (!this.isLeaf(item)) throw new HttpError(409, "只有末级任务才能分配，里程碑和包含子任务的任务无法直接分配");
    if (item.payload.needsApproval === true) throw new HttpError(409, "请先确认此子任务，再分配负责人");
    if (item.ownerState === "reviewing") throw new HttpError(409, "此任务在等待审核");
    if (this.liveRunOf(itemId)) throw new HttpError(409, "此任务已经在运行或排队");
    // The kernel checks the budget only when it enqueues (after claiming); the mock refuses up front.
    this.assertBudget();
    const timeoutMs = typeof body.timeoutMs === "number" && body.timeoutMs > 0 ? body.timeoutMs : typeof item.payload.timeoutMs === "number" ? item.payload.timeoutMs : DEFAULT_TIMEOUT_MS;
    // Like the kernel's assignItem: an explicit skipReview wins, then the card's own review setting, then the old flag.
    const cardReview = (item.payload.autonomy as ItemAutonomy | undefined)?.review;
    const skipReview = typeof body.skipReview === "boolean" ? body.skipReview : cardReview ? cardReview === "none" : item.payload.skipReview === true;
    this.settings.set(itemId, { skipReview, timeoutMs });

    this.update(itemId, {
      payload: { ...item.payload, ...(typeof body.skipReview === "boolean" ? { skipReview } : {}), ...(typeof body.timeoutMs === "number" && body.timeoutMs > 0 ? { timeoutMs } : {}) },
    });
    if (item.owner !== agentId) {
      this.update(itemId, { owner: agentId, ownerState: "editing" });
      this.append(agentId, "owner.claimed", { owner: agentId, state: "editing", assignedBy: HUMAN }, itemId);
    } else {
      this.update(itemId, { ownerState: "editing" });
    }
    const run = this.launch(itemId, agentId);
    return { status: 202, body: { runId: run.runId, queued: run.state === "queued", item: this.items.get(itemId) } };
  }

  private cancel(runId: string) {
    const run = this.runs.get(runId);
    if (!run) throw new HttpError(400, `Run not found: ${runId}`, "RUN_NOT_FOUND");
    if (run.state !== "queued" && run.state !== "running") throw new HttpError(409, "这次运行已经结束", "RUN_NOT_CANCELLABLE");
    for (const t of run.timers) clearTimeout(t);
    run.timers = [];
    const wasRunning = run.state === "running";
    run.state = "cancelled";
    run.endedAt = now();
    run.summary = "已取消";
    this.queues.set(run.agentId, (this.queues.get(run.agentId) ?? []).filter((id) => id !== runId));
    const item = run.itemId ? this.items.get(run.itemId) : undefined;
    if (item?.status === "active" && run.purpose === "task") this.update(item.id, { ownerState: "editing" });
    this.append(HUMAN, "run.cancelled", { runId, itemId: run.itemId, agentId: run.agentId }, run.itemId);
    if (wasRunning) this.release(run.agentId, runId);
    return { status: 200, body: { run: this.summaryOf(run), item: item ? this.items.get(item.id) : null } };
  }

  private review(itemId: string, body: Record<string, unknown>) {
    const item = this.mustItem(itemId);
    const verdict = body.verdict;
    const comment = typeof body.comment === "string" ? body.comment.trim() : "";
    if (verdict !== "approve" && verdict !== "changes") throw new HttpError(400, "verdict 只能是 approve 或 changes");

    if (item.status === "resolved") throw new HttpError(409, `Slice ${itemId} is already resolved.`, "ITEM_ALREADY_RESOLVED");
    if (item.ownerState !== "reviewing") throw new HttpError(409, `Slice ${itemId} is not awaiting review (current ownerState=${item.ownerState}).`, "ITEM_NOT_REVIEWING");
    const previousOwner = item.owner;
    const lastReview = { verdict, comment, by: HUMAN, at: now() };
    if (verdict === "approve") {
      // Like the kernel route: merge first; a conflict leaves the card blocked and answers 409.
      const merge = this.mergeWorktree(item);
      if (merge.conflict) {
        throw new HttpError(409, `Worktree merge conflict on files: ${(merge.conflictFiles ?? []).join(", ")}`, "WORKTREE_CONFLICT", { conflictFiles: merge.conflictFiles ?? [], item: this.items.get(itemId) });
      }
      this.update(itemId, { status: "resolved", owner: null, ownerState: "done", payload: { ...item.payload, lastReview } });
      if (previousOwner) this.append(HUMAN, "owner.released", { previousOwner, nextState: "done" }, itemId);
      const event = this.append(HUMAN, "item.reviewed", { verdict, comment, previousOwner, by: HUMAN }, itemId);
      return { status: 200, body: { item: this.items.get(itemId), event } };
    }
    const agentId = previousOwner;
    if (!agentId) throw new HttpError(409, `Slice ${itemId} has no owner to request changes from.`, "ITEM_NO_OWNER");
    if (!comment) throw new HttpError(400, "请填写退回意见");
    this.update(itemId, { ownerState: "editing", payload: { ...item.payload, lastReview } });
    const event = this.append(HUMAN, "item.reviewed", { verdict, comment, previousOwner, by: HUMAN }, itemId);
    const run = this.launch(itemId, agentId, { answering: comment });
    // Patch the new runId onto the event, like the kernel's response does.
    event.payload.runId = run.runId;
    return { status: 200, body: { item: this.items.get(itemId), event, runId: run.runId } };
  }

  private approveSubtask(itemId: string) {
    const item = this.mustItem(itemId);
    if (item.payload.needsApproval !== true) throw new HttpError(409, "此任务不需要确认");
    this.update(itemId, { payload: { ...item.payload, needsApproval: false } });
    this.append(HUMAN, "item.amended", { reason: "approve-subtask", changes: { needsApproval: false } }, itemId);
    this.scheduleSwarm();
    return { status: 200, body: { item: this.items.get(itemId) } };
  }

  private patch(itemId: string, body: Record<string, unknown>) {
    const item = this.mustItem(itemId);
    const patch: Partial<BoardItem> = {};
    if (typeof body.title === "string" && body.title.trim()) patch.title = body.title.trim();
    if (typeof body.summary === "string") patch.summary = body.summary;
    const payload = body.payload && typeof body.payload === "object" && !Array.isArray(body.payload)
      ? { ...(body.payload as Record<string, unknown>) }
      : {};
    const raw = body.keel !== undefined ? body.keel : payload.keel;
    const node = raw == null ? raw : this.prepareNode(item, raw, body.keel !== undefined ? this.nodes.get(itemId) : undefined);
    if (node && body.keel !== undefined) payload.keel = keelPayloadFromNode(node, item.payload.keel, raw);
    if (raw !== undefined || Object.keys(payload).length) patch.payload = { ...item.payload, ...payload };
    if (node === null) delete patch.payload?.keel;
    this.update(itemId, patch);
    this.append(HUMAN, "item.amended", { reason: "patch", changes: { title: patch.title, summary: patch.summary, ...(payload.autonomy !== undefined ? { autonomy: payload.autonomy } : {}) } }, itemId);
    if (node !== undefined) this.recordNode(itemId, node);
    this.scheduleSwarm();
    return { status: 200, body: { item: this.items.get(itemId) } };
  }

  private replaceNode(itemId: string, body: Record<string, unknown> | null) {
    const item = this.mustItem(itemId);
    const node = this.recordNode(itemId, body === null ? null : this.prepareNode(item, body));
    const payload = { ...item.payload };
    if (node) payload.keel = keelPayloadFromNode(node, body);
    else delete payload.keel;
    this.update(item.id, { payload });
    return { status: 200, body: { node } };
  }

  private claim(itemId: string, body: Record<string, unknown>) {
    const agentId = String(body.agentId ?? "");
    if (!this.members().some((a) => a.id === agentId)) throw new HttpError(400, `Agent not registered: ${agentId}`, "AGENT_NOT_FOUND");
    const reason = typeof body.reason === "string" ? body.reason : undefined;
    if (body.self === true) return { status: 200, body: this.selfClaim(itemId, agentId, reason) };
    const item = this.mustItem(itemId);
    if (item.owner && item.owner !== agentId) throw new HttpError(409, `Slice ${itemId} is already owned by ${item.owner}`, "SLICE_ALREADY_OWNED");
    this.update(itemId, { owner: agentId, ownerState: "editing" });
    this.append(agentId, "owner.claimed", { owner: agentId, state: "editing", ...(reason ? { reason } : {}) }, itemId);
    return { status: 200, body: { item: this.items.get(itemId) } };
  }

  private release_(itemId: string, body: Record<string, unknown>) {
    const item = this.mustItem(itemId);
    const nextState = (typeof body.nextState === "string" ? body.nextState : "done") as BoardItem["ownerState"];
    this.update(itemId, { owner: null, ownerState: nextState });
    this.append(String(body.actor ?? HUMAN), "owner.released", { previousOwner: item.owner, nextState }, itemId);
    this.scheduleSwarm();
    return { status: 200, body: { item: this.items.get(itemId) } };
  }

  /**
   * Change settings the way another tab or the CLI would: straight on the kernel, no event, nothing
   * told to this page (the real kernel's PATCH routes emit nothing either). Used by e2e via `__keelMock`.
   */
  changeElsewhere(change: { autonomy?: Partial<AutonomyConfig>; budget?: Partial<BudgetLimits> & { reset?: boolean } }): void {
    if (change.autonomy) this.patchAutonomy({ autonomy: change.autonomy });
    if (change.budget) this.patchBudget(change.budget);
  }

  private patchAutonomy(body: Record<string, unknown>) {
    const raw = (body.autonomy && typeof body.autonomy === "object" && !Array.isArray(body.autonomy) ? body.autonomy : body) as Record<string, unknown>;
    const { worktree: _ignored, ...patch } = raw;
    this.autonomy = { ...this.autonomy, ...(patch as Partial<AutonomyConfig>) };
    if (body.worktree && typeof body.worktree === "object") this.worktreeConfig = { ...this.worktreeConfig, ...(body.worktree as Partial<WorktreeConfig>) };
    this.scheduleSwarm();
    return { status: 200, body: { autonomy: { ...this.autonomy }, worktree: { ...this.worktreeConfig } } };
  }

  private patchBudget(body: Record<string, unknown>) {
    const { reset, ...limits } = body as Partial<BudgetLimits> & { reset?: boolean };
    this.budgetLimits = { ...this.budgetLimits, ...limits };
    if (reset) this.budgetStartedAt = Date.now();
    const snap = this.budgetSnapshot();
    if (!snap.exhausted) {
      this.budgetNotified = false;
      this.scheduleSwarm();
    }
    return { status: 200, body: snap };
  }

  private async route(method: string, url: URL, body: Record<string, unknown>): Promise<{ status: number; body: unknown }> {
    const path = url.pathname;
    const q = url.searchParams;
    let m: RegExpMatchArray | null;

    // `&legacy=1`: answer like a kernel from before the core loop (no `code` yet), to check the web degrades.
    if (this.legacy && (path.startsWith("/api/runs") || /^\/api\/items\//.test(path) || path.startsWith("/api/config") || path.startsWith("/api/budget"))) {
      return { status: 404, body: { error: `Not found: ${method} ${path}` } };
    }

    if (this.noM6 && (path.startsWith("/api/config/autonomy") || path === "/api/budget" || /\/(recommend|claim|release)$/.test(path))) {
      return { status: 404, body: { error: `Not found: ${method} ${path}`, code: "ROUTE_NOT_FOUND" } };
    }

    if (method === "GET" && path === "/api/health") return { status: 200, body: { ok: true, demo: true } };
    if (method === "GET" && path === "/api/agents") {
      return {
        status: 200,
        body: {
          agents: this.agents.map((a) => ({ ...a, status: this.active.has(a.id) ? "running" : "idle", queueLength: this.queues.get(a.id)?.length ?? 0 })),
        },
      };
    }
    if (method === "GET" && path === "/api/keel" && !this.legacy) return { status: 200, body: { nodes: [...this.nodes.values()] } };
    if (method === "GET" && path === "/api/board") return { status: 200, body: { items: [...this.items.values()] } };
    if (method === "GET" && path === "/api/briefings") return { status: 200, body: { briefings: this.briefings } };
    if (method === "GET" && path === "/api/events") {
      const after = Number(q.get("afterSeq") ?? 0);
      const limit = Math.min(Number(q.get("limit") ?? 100), 500);
      return { status: 200, body: { events: this.events.filter((e) => e.seq > after).slice(0, limit) } };
    }


    if (method === "GET" && path === "/api/config/autonomy") return { status: 200, body: { autonomy: { ...this.autonomy }, worktree: { ...this.worktreeConfig } } };
    if (method === "PATCH" && path === "/api/config/autonomy") return this.patchAutonomy(body);
    if (method === "GET" && path === "/api/budget") return { status: 200, body: this.budgetSnapshot() };
    if (method === "PATCH" && path === "/api/budget") return this.patchBudget(body);
    if ((m = path.match(/^\/api\/items\/([^/]+)\/recommend$/)) && method === "GET") return { status: 200, body: await this.recommend(decodeURIComponent(m[1]!), q.get("mode")) };
    if ((m = path.match(/^\/api\/board\/items\/([^/]+)\/files\/diff$/)) && method === "GET") return this.fileDiff(decodeURIComponent(m[1]!), q.get("path"));
    if ((m = path.match(/^\/api\/items\/([^/]+)\/claim$/)) && method === "POST") return this.claim(decodeURIComponent(m[1]!), body);
    if ((m = path.match(/^\/api\/items\/([^/]+)\/release$/)) && method === "POST") return this.release_(decodeURIComponent(m[1]!), body);

    if ((method === "PUT" || method === "DELETE") && (m = path.match(/^\/api\/items\/([^/]+)\/keel$/))) {
      return this.replaceNode(decodeURIComponent(m[1]!), method === "PUT" ? body : null);
    }
    if (method === "POST" && path === "/api/intent") {
      const previous = [...this.items.values()].find((item) => item.zone === "intent" && item.status === "active");
      const item = this.card({
        zone: "intent", kind: "project_intent", title: String(body.title), summary: String(body.summary ?? ""),
        payload: previous?.payload,
      });
      if (previous) this.update(previous.id, { status: "superseded", supersededBy: item.id });
      return { status: 201, body: { item } };
    }
    if (method === "POST" && path === "/api/board/items") {
      const item = this.card({
        title: String(body.title ?? "").trim() || "未命名",
        summary: String(body.summary ?? ""),
        zone: String(body.zone ?? "tasks"),
        kind: String(body.kind ?? "task"),
        payload: (body.payload as Record<string, unknown>) ?? {},
      });
      this.scheduleSwarm();
      return { status: 201, body: { item } };
    }
    if ((m = path.match(/^\/api\/items\/([^/]+)$/)) && method === "PATCH") return this.patch(decodeURIComponent(m[1]!), body);
    if ((m = path.match(/^\/api\/items\/([^/]+)\/assign$/)) && method === "POST") return this.assign(decodeURIComponent(m[1]!), body);
    if ((m = path.match(/^\/api\/items\/([^/]+)\/review$/)) && method === "POST") return this.review(decodeURIComponent(m[1]!), body);
    if ((m = path.match(/^\/api\/items\/([^/]+)\/approve-subtask$/)) && method === "POST") return this.approveSubtask(decodeURIComponent(m[1]!));
    if ((m = path.match(/^\/api\/runs\/([^/]+)\/cancel$/)) && method === "POST") return this.cancel(decodeURIComponent(m[1]!));
    if (method === "GET" && path === "/api/runs") {
      const itemId = q.get("itemId");
      const agentId = q.get("agentId");
      const limit = Number(q.get("limit") ?? 50);
      const runs = [...this.runs.values()]
        .filter((r) => (!itemId || r.itemId === itemId) && (!agentId || r.agentId === agentId))
        .reverse()
        .slice(0, limit)
        .map((r) => this.summaryOf(r));
      return { status: 200, body: { runs } };
    }
    if ((m = path.match(/^\/api\/runs\/([^/]+)$/)) && method === "GET") {
      const run = this.runs.get(decodeURIComponent(m[1]!));
      if (!run) throw new HttpError(400, `Run not found: ${m[1]}`, "RUN_NOT_FOUND");
      const detail: RunDetail = {
        ...this.summaryOf(run),
        output: run.output.join("\n"),
        resultBlock: run.resultBlock,
        progress: run.progress.map((p) => ({ ...p })),
        artifacts: run.artifactIds.map((id) => this.items.get(id)).filter((i): i is BoardItem => Boolean(i)),
      };
      return { status: 200, body: { run: detail } };
    }
    if ((m = path.match(/^\/api\/briefings\/([^/]+)\/ack$/)) && method === "POST") {
      const briefing = this.briefings.find((b) => b.id === decodeURIComponent(m![1]!));
      if (!briefing) throw new HttpError(400, "Briefing not found");
      briefing.status = "handled";
      this.append(HUMAN, "briefing.handled", { briefingId: briefing.id }, briefing.refItemId);
      return { status: 200, body: { briefing } };
    }
    // Decisions, mail and direct invoke are not simulated: the UI sees what an old kernel would say.
    return { status: 404, body: { error: `Not found: ${method} ${path}（模拟内核未实现）`, code: "ROUTE_NOT_FOUND" } };
  }

  async fetch(path: string, init: RequestInit): Promise<Response> {
    const url = new URL(path, "http://mock.local");
    const method = (init.method ?? "GET").toUpperCase();
    let body: Record<string, unknown> = {};
    if (typeof init.body === "string" && init.body) {
      try {
        body = JSON.parse(init.body) as Record<string, unknown>;
      } catch {
        return json(400, { error: "Invalid JSON body" });
      }
    }
    // A breath of latency, so loading states are real.
    await sleep(40);
    try {
      const { status, body: out } = await this.route(method, url, body);
      return json(status, out);
    } catch (err) {
      if (err instanceof HttpError) return json(err.status, { error: err.message, ...(err.code ? { code: err.code } : {}), ...err.extra });
      return json(400, { error: err instanceof Error ? err.message : String(err) });
    }
  }
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

export const mockKernel = new MockKernel();
// Handy from devtools: __keelMock.events, __keelMock.runs.
(globalThis as { __keelMock?: MockKernel }).__keelMock = mockKernel;
