/**
 * In-page fake kernel for `?loop=mock`: speaks the §12 core-loop API (docs/plans/keel-core-loop.md)
 * plus the read routes the web already uses, and streams ledger events like the real SSE.
 *
 * It exists so the web half (P2) can be built and tested before the kernel half (P1) lands.
 * Nothing here is authoritative: when the two disagree, §12 and the real kernel win.
 *
 * Members follow a script picked from the card's title:
 *   (default)   progress → artifact → submit
 *   「超时」     hangs until its timeout (capped to a few ticks so you can watch it)
 *   「不提交」   works, then ends without submitting (unsubmitted)
 *   「子卡」     also files a subtask that waits for your approval
 *   「受阻」     marks the card blocked and stops
 * `&tick=<ms>` sets the pace (default 1200 ms per step); `&legacy=1` plays a kernel without §12.
 */
import { defaultKeelNodeFields, keelPayloadFromNode, readKeelNodeFields, validateKeelNodeLinks, type AgentDescriptor, type BoardItem, type KeelNodeMeta, type LedgerEvent, type RunUsage, type SecretaryBriefing } from "@keel/shared";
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
  itemId: string;
  state: RunState;
  queuedAt: string;
  startedAt: string | null;
  endedAt: string | null;
  output: string[];
  progress: RunProgress[];
  artifacts: RunArtifact[];
  /** The artifact cards this run filed, for the run detail (P1 returns the cards themselves). */
  artifactIds: string[];
  resultBlock: ResultBlock | null;
  summary: string;
  submitted: boolean;
  error?: string;
  usage?: RunUsage;
  timers: Array<ReturnType<typeof setTimeout>>;
  /** Review comment this run is answering, if it is a re-run. */
  answering?: string;
}

interface CardSettings {
  skipReview: boolean;
  timeoutMs: number;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** Same codes as the P1 kernel: a missing card / run / member is 400 + `*_NOT_FOUND`. */
    readonly code?: string,
  ) {
    super(message);
  }
}

function now(): string {
  return new Date().toISOString();
}

function tickFromUrl(): number {
  const raw = typeof window === "undefined" ? null : new URLSearchParams(window.location.search).get("tick");
  const n = raw ? Number(raw) : NaN;
  return Number.isFinite(n) && n >= 20 ? n : 1200;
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
  readonly legacy = typeof window !== "undefined" && new URLSearchParams(window.location.search).get("legacy") === "1";

  private agents: AgentDescriptor[] = [
    { id: "claude-member", name: "Claude", adapter: "claude-cli", role: "member", capabilities: ["代码", "文档", "复核"], status: "idle" },
    { id: "codex-member", name: "Codex", adapter: "codex-cli", role: "member", capabilities: ["代码", "测试"], status: "idle" },
    { id: SECRETARY, name: "天晴小秘书", adapter: "mock", role: "secretary", capabilities: ["整理", "提醒"], status: "idle" },
  ];

  constructor() {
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

  private card(input: { title: string; summary?: string; zone?: string; kind?: string; author?: string; payload?: Record<string, unknown>; status?: BoardItem["status"] }): BoardItem {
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
    this.append(item.author, item.zone === "intent" ? "intent.set" : "item.created", { zone: item.zone, kind: item.kind, title: item.title }, item.id);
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

  private seed(): void {
    this.card({ zone: "intent", kind: "intent", title: "Keel 核心闭环（模拟内核）", summary: "派活 → 运行 → 提交 → 复核 → 勾上。这是网页内的假内核，地址里去掉 ?loop=mock 回到真实内核。" });
    const p2 = this.card({ title: "网页闭环", kind: "milestone", payload: { keel: { kind: "milestone", order: 1, tag: "P2" } } });
    const p3 = this.card({ title: "真实演练", kind: "milestone", payload: { keel: { kind: "milestone", order: 2, tag: "P3" } } });
    const done = this.card({ title: "接口草案", summary: "第 12 节接口定稿。", payload: { keel: { parent: p2.id, order: 1 } } });
    this.update(done.id, { status: "resolved", ownerState: "done" });
    this.append(HUMAN, "item.amended", { reason: "seed", changes: { status: "resolved" } }, done.id);
    this.card({ title: "运行记录面板", summary: "抽屉里看运行列表、输出、产物。", payload: { keel: { parent: p2.id, order: 2 } } });
    this.card({ title: "Claude 做一张小卡", summary: "真实 CLI 走完闭环。", payload: { keel: { parent: p3.id, order: 1 } } });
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

  private liveRunOf(itemId: string): MockRun | undefined {
    for (const run of this.runs.values()) if (run.itemId === itemId && (run.state === "queued" || run.state === "running")) return run;
    return undefined;
  }

  /** Queue or start a run for `agentId` on `itemId`. */
  private launch(itemId: string, agentId: string, answering?: string): MockRun {
    const run: MockRun = {
      runId: this.nextId("run"),
      agentId,
      itemId,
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
      answering,
    };
    this.runs.set(run.runId, run);
    if (this.active.has(agentId)) {
      this.queues.set(agentId, [...(this.queues.get(agentId) ?? []), run.runId]);
      this.append(agentId, "run.queued", { runId: run.runId, itemId, position: this.queues.get(agentId)!.length }, itemId);
    } else {
      this.start(run);
    }
    return run;
  }

  private start(run: MockRun): void {
    run.state = "running";
    run.startedAt = now();
    this.active.set(run.agentId, run.runId);
    this.update(run.itemId, { owner: run.agentId, ownerState: "editing" });
    this.append(run.agentId, "run.started", { runId: run.runId, itemId: run.itemId, sliceId: run.itemId, reads: { intentId: this.intentId(), sliceId: run.itemId, divergenceIds: [], inboxSeqs: [] } }, run.itemId);
    this.script(run);
  }

  private intentId(): string | null {
    for (const item of this.items.values()) if (item.zone === "intent" && item.status === "active") return item.id;
    return null;
  }

  private script(run: MockRun): void {
    const item = this.items.get(run.itemId)!;
    const settings = this.settings.get(run.itemId) ?? { skipReview: item.payload.skipReview === true, timeoutMs: DEFAULT_TIMEOUT_MS };
    const at = (steps: number, fn: () => void) => run.timers.push(setTimeout(() => run.state === "running" && fn(), steps * this.tick));
    const title = item.title;

    if (title.includes("超时")) {
      at(0.5, () => this.progress(run, "开始读代码……这次会卡住"));
      // The real default is 3 hours; the mock caps it so the timeout is watchable.
      run.timers.push(setTimeout(() => run.state === "running" && this.finish(run, { ok: false, error: `超时（${Math.round(settings.timeoutMs / 60000)} 分钟上限，模拟里提前触发）` }), Math.min(settings.timeoutMs, this.tick * 4)));
      return;
    }

    at(1, () => this.progress(run, run.answering ? `按复核意见修改：${run.answering}` : "读完卡片和上下文，开始动手"));
    if (title.includes("受阻")) {
      at(2, () => {
        this.update(run.itemId, { ownerState: "waiting" });
        this.append(run.agentId, "task.blocked", { runId: run.runId, reason: "需要先定接口返回体" }, run.itemId);
        this.brief("task.blocked", run.itemId, `受阻：${title}`, "成员说需要先定接口返回体，等你或天晴给个说法。");
        // Like P1 (§13 item 5): a blocked run counts as finished, the card stays "waiting".
        this.finish(run, { ok: true, submitted: false, blocked: true });
      });
      return;
    }
    if (title.includes("子卡")) {
      at(1.5, () => {
        // Same shape as P1's createSubtask (keel.kind "task", §13 item 2).
        const sub = this.card({
          title: `${title} · 补测试`,
          summary: "成员拆出来的子卡。",
          author: run.agentId,
          payload: { needsApproval: true, keel: { parent: run.itemId, kind: "task" }, links: { derivedFrom: [run.itemId] } },
        });
        this.output(run, `建了子卡「${sub.title}」，等你确认`);
      });
    }
    at(2, () => {
      this.progress(run, "改完了，正在跑测试");
      this.artifact(run, { title: "改动摘要", kind: "diff", body: `--- a/apps/web/src/${run.itemId}.ts\n+++ b/apps/web/src/${run.itemId}.ts\n@@\n-// TODO\n+export const done = true;` });
    });
    if (title.includes("不提交")) {
      at(3, () => {
        this.output(run, "做完了。（忘了调用 keel submit，也没写结果块）");
        this.finish(run, { ok: true, submitted: false });
      });
      return;
    }
    at(3, () => {
      this.artifact(run, { title: "测试结果", kind: "test", body: "12 passed, 0 failed" });
      const summary = run.answering ? `已按意见改好：${run.answering}` : `「${title}」做完了，测试通过。`;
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
    run.summary = summary;
    run.submitted = true;
    const item = this.items.get(run.itemId)!;
    const at = now();
    const payload: Record<string, unknown> = { ...item.payload, lastSubmission: { by: run.agentId, summary, runId: run.runId, at } };
    if (skipReview) {
      payload.lastReview = { verdict: "approve", comment: "skipReview enabled", by: "auto", at };
      this.update(run.itemId, { status: "resolved", owner: null, ownerState: "done", payload });
      this.append(run.agentId, "item.submitted", { runId: run.runId, summary, skipReview: true }, run.itemId);
      // Like P1: the auto-approval also releases the claim on the ledger (§13 item 8).
      this.append(HUMAN, "owner.released", { previousOwner: run.agentId, nextState: "done" }, run.itemId);
      this.append(HUMAN, "item.reviewed", { verdict: "approve", comment: "skipReview enabled", auto: true }, run.itemId);
    } else {
      this.update(run.itemId, { ownerState: "reviewing", payload });
      this.append(run.agentId, "item.submitted", { runId: run.runId, summary, skipReview: false }, run.itemId);
    }
    this.finish(run, { ok: true, submitted: true });
  }

  private finish(run: MockRun, result: { ok: boolean; submitted?: boolean; blocked?: boolean; error?: string }): void {
    for (const t of run.timers) clearTimeout(t);
    run.timers = [];
    run.endedAt = now();
    run.state = !result.ok ? "failed" : result.submitted || result.blocked ? "finished" : "unsubmitted";
    run.error = result.error;
    if (result.error) run.summary = result.error;
    // Like 8fdb835: the CLI's own count. Claude-style reports a cost and cache writes; Codex-style only tokens.
    const outputTokens = 120 * run.output.length;
    run.usage = run.agentId === "claude-member"
      ? { inputTokens: 12, cachedInputTokens: 48_000, cacheCreationTokens: 2_400, outputTokens, totalCostUsd: 0.0412 }
      : { inputTokens: 52_000, cachedInputTokens: 40_000, outputTokens };
    // Not submitted (or failed): the card simply stays claimed ("editing", §4.3); a blocked one keeps "waiting".
    this.append(
      run.agentId,
      "run.finished",
      { runId: run.runId, itemId: run.itemId, ok: result.ok, state: run.state, submitted: Boolean(result.submitted), summary: run.summary.slice(0, 200), error: result.error, durationMs: this.duration(run), usage: run.usage },
      run.itemId,
    );
    this.release(run.agentId, run.runId);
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
    const briefing: SecretaryBriefing = { id: this.nextId("brief"), triggerEventSeq: trigger.seq, triggerKind, refItemId, headline, summary, suggestedActions: [], status: "open", createdAt: now() };
    this.briefings.push(briefing);
    this.append(SECRETARY, "briefing.created", { briefingId: briefing.id, headline }, refItemId);
  }

  private summaryOf(run: MockRun): RunSummary {
    return {
      runId: run.runId,
      agentId: run.agentId,
      itemId: run.itemId,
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

  /* ───────── routes ───────── */

  private mustItem(itemId: string): BoardItem {
    const item = this.items.get(itemId);
    // Like P1: a missing card is 400 + ITEM_NOT_FOUND; only the router's fallback is a 404.
    if (!item) throw new HttpError(400, `Board item not found: ${itemId}`, "ITEM_NOT_FOUND");
    return item;
  }

  private assign(itemId: string, body: Record<string, unknown>) {
    const item = this.mustItem(itemId);
    const agentId = String(body.agentId ?? "");
    if (!this.agents.some((a) => a.id === agentId && a.role === "member")) throw new HttpError(400, `Agent not registered: ${agentId}`, "AGENT_NOT_FOUND");
    if (item.status === "resolved") throw new HttpError(409, "这张卡已经完成，不能再派");
    if (item.status !== "active") throw new HttpError(409, "这张卡已经不在进行中");
    if (!this.isLeaf(item)) throw new HttpError(409, "只有叶子卡才能派活，里程碑和父卡不行");
    if (item.payload.needsApproval === true) throw new HttpError(409, "这张子卡还没经你确认，不能派");
    if (item.ownerState === "reviewing") throw new HttpError(409, "这张卡在等你复核");
    if (this.liveRunOf(itemId)) throw new HttpError(409, "这张卡已经在运行或排队");
    const timeoutMs = typeof body.timeoutMs === "number" && body.timeoutMs > 0 ? body.timeoutMs : typeof item.payload.timeoutMs === "number" ? item.payload.timeoutMs : DEFAULT_TIMEOUT_MS;
    const skipReview = body.skipReview === true;
    this.settings.set(itemId, { skipReview, timeoutMs });
    // Like P1: skipReview and the per-card timeout are kept on the card (§13 item 7), so the form can show them again.
    this.update(itemId, { payload: { ...item.payload, skipReview, ...(typeof body.timeoutMs === "number" && body.timeoutMs > 0 ? { timeoutMs } : {}) } });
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
    run.summary = "被你取消";
    this.queues.set(run.agentId, (this.queues.get(run.agentId) ?? []).filter((id) => id !== runId));
    const item = this.items.get(run.itemId);
    if (item?.status === "active") this.update(run.itemId, { ownerState: "editing" });
    this.append(HUMAN, "run.cancelled", { runId, itemId: run.itemId, agentId: run.agentId }, run.itemId);
    if (wasRunning) this.release(run.agentId, runId);
    return { status: 200, body: { run: this.summaryOf(run), item: this.items.get(run.itemId) } };
  }

  private review(itemId: string, body: Record<string, unknown>) {
    const item = this.mustItem(itemId);
    const verdict = body.verdict;
    const comment = typeof body.comment === "string" ? body.comment.trim() : "";
    if (verdict !== "approve" && verdict !== "changes") throw new HttpError(400, "verdict 只能是 approve 或 changes");
    // Same order and codes as the kernel's reviewItem (8fdb835).
    if (item.status === "resolved") throw new HttpError(409, `Slice ${itemId} is already resolved.`, "ITEM_ALREADY_RESOLVED");
    if (item.ownerState !== "reviewing") throw new HttpError(409, `Slice ${itemId} is not awaiting review (current ownerState=${item.ownerState}).`, "ITEM_NOT_REVIEWING");
    const previousOwner = item.owner;
    const lastReview = { verdict, comment, by: HUMAN, at: now() };
    if (verdict === "approve") {
      this.update(itemId, { status: "resolved", owner: null, ownerState: "done", payload: { ...item.payload, lastReview } });
      if (previousOwner) this.append(HUMAN, "owner.released", { previousOwner, nextState: "done" }, itemId);
      const event = this.append(HUMAN, "item.reviewed", { verdict, comment, previousOwner }, itemId);
      return { status: 200, body: { item: this.items.get(itemId), event } };
    }
    const agentId = previousOwner;
    if (!agentId) throw new HttpError(409, `Slice ${itemId} has no owner to request changes from.`, "ITEM_NO_OWNER");
    if (!comment) throw new HttpError(400, "打回要附上意见");
    this.update(itemId, { ownerState: "editing", payload: { ...item.payload, lastReview } });
    const event = this.append(HUMAN, "item.reviewed", { verdict, comment, previousOwner }, itemId);
    const run = this.launch(itemId, agentId, comment);
    // Patch the new runId onto the event, like the kernel's response does.
    event.payload.runId = run.runId;
    return { status: 200, body: { item: this.items.get(itemId), event, runId: run.runId } };
  }

  private approveSubtask(itemId: string) {
    const item = this.mustItem(itemId);
    if (item.payload.needsApproval !== true) throw new HttpError(409, "这张卡不需要确认");
    this.update(itemId, { payload: { ...item.payload, needsApproval: false } });
    this.append(HUMAN, "item.amended", { reason: "approve-subtask", changes: { needsApproval: false } }, itemId);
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
    this.append(HUMAN, "item.amended", { reason: "patch", changes: { title: patch.title, summary: patch.summary } }, itemId);
    if (node !== undefined) this.recordNode(itemId, node);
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

  private route(method: string, url: URL, body: Record<string, unknown>): { status: number; body: unknown } {
    const path = url.pathname;
    const q = url.searchParams;
    let m: RegExpMatchArray | null;

    // `&legacy=1`: answer like a kernel from before the core loop (no `code` yet), to check the web degrades.
    if (this.legacy && (path.startsWith("/api/runs") || /^\/api\/items\//.test(path))) {
      return { status: 404, body: { error: `Not found: ${method} ${path}` } };
    }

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
    if ((method === "PUT" || method === "DELETE") && (m = path.match(/^\/api\/items\/([^/]+)\/keel$/))) {
      return this.replaceNode(decodeURIComponent(m[1]!), method === "PUT" ? body : null);
    }
    if (method === "POST" && path === "/api/board/items") {
      const item = this.card({
        title: String(body.title ?? "").trim() || "未命名",
        summary: String(body.summary ?? ""),
        zone: String(body.zone ?? "tasks"),
        kind: String(body.kind ?? "task"),
        payload: (body.payload as Record<string, unknown>) ?? {},
      });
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
    await new Promise((resolve) => setTimeout(resolve, 40));
    try {
      const { status, body: out } = this.route(method, url, body);
      return json(status, out);
    } catch (err) {
      if (err instanceof HttpError) return json(err.status, err.code ? { error: err.message, code: err.code } : { error: err.message });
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
