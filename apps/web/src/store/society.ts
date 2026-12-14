import { LEDGER_KINDS, setKnownAgents } from "../lib/labels";
import { useSyncExternalStore } from "react";
import type { AgentDescriptor, AutonomyConfig, BoardItem, BudgetSnapshot, LedgerEvent, SecretaryBriefing, WorktreeConfig } from "@keel/shared";
import { ApiError, api } from "../lib/api";
import { EMPTY_AUTONOMY, foldAutonomy, type AutonomyLedger } from "../lib/autonomy";
import { LOOP_EVENT_KINDS } from "../lib/loop-types";
import { openStream, type StreamLike } from "../lib/transport";
import { applyKeelEvents, type KeelBoard } from "../keel/source";
import { foldRuns, type LedgerRun } from "./loop-runs";
import { foldTally, type MemberTally } from "./member-tally";

export type ConnectionState = "connecting" | "live" | "reconnecting" | "offline";


export type LoopSupport = "unknown" | "yes" | "no";

export interface AgentRun {
  runId: string;
  sliceId: string | null;
  startedAt: string;
}

export interface SocietyState {
  connection: ConnectionState;
  demo: boolean;
  loaded: boolean;
  error: string | null;
  items: KeelBoard;
  agents: AgentDescriptor[];
  briefings: SecretaryBriefing[];
  /** Most recent ledger events, ascending by seq. */
  events: LedgerEvent[];
  decisionRounds: ReadonlyMap<string, number>;
  lastSeq: number;
  running: Record<string, AgentRun>;
  /** Every run the ledger has mentioned, by runId (core loop). */
  runs: Record<string, LedgerRun>;
  /** Per member and day: cards finished, reviews given, work sent back. */
  memberTally: MemberTally;
  loopSupport: LoopSupport;

  autonomyLedger: AutonomyLedger;

  autonomy: AutonomyConfig | null;
  worktreeConfig: WorktreeConfig | null;
  budget: BudgetSnapshot | null;

  autonomySupport: LoopSupport;
}

const EVENT_WINDOW = 400;
/** Run lifecycle events move cards (claim, reviewing, back to claimed) and member queues. */
const RUN_KINDS = new Set<string>(["run.queued", "run.started", "run.finished", "run.cancelled"]);
/** What moves the budget (or says it ran out). */
/** `?autonomyPoll=ms` lets the e2e run see another tab's change without waiting the full interval. */
const AUTONOMY_POLL_MS = (() => {
  const raw = typeof window === "undefined" ? null : Number(new URLSearchParams(window.location.search).get("autonomyPoll"));
  return raw && raw >= 200 ? raw : 15_000;
})();
const BUDGET_KINDS = new Set<string>(["run.queued", "run.finished", "run.cancelled", "budget.exhausted"]);
const BOARD_KINDS = new Set<string>([
  ...RUN_KINDS,
  "item.submitted",
  "item.reviewed",
  "worktree.conflict",
  "worktree.merged",
  "task.blocked",
  "intent.set",
  "item.created",
  "item.amended",
  "item.superseded",
  "keel.node.set",
  "keel.node.removed",
  "owner.claimed",
  "owner.released",
  "divergence.opened",
  "divergence.resolved",
  "proposal.submitted",
  "sovereign.decided",
]);
const BRIEFING_KINDS = new Set<string>(["briefing.created", "briefing.handled", "divergence.resolved", "sovereign.decided"]);

type Listener = () => void;
type FxListener = (event: LedgerEvent) => void;

function boardSnapshot(items: BoardItem[], keelNodes: KeelBoard["keelNodes"]): KeelBoard {
  return Object.assign(new Map(items.map((item) => [item.id, item])), { keelNodes });
}

// Count all follow-up requests, including those outside the visible history window.
function decisionRounds(events: LedgerEvent[], previous: ReadonlyMap<string, number> = new Map()) {
  let rounds: Map<string, number> | undefined;
  for (const event of events) {
    if (event.kind !== "sovereign.decided" || event.payload.action !== "debate" || !event.refId) continue;
    rounds ??= new Map(previous);
    rounds.set(event.refId, (rounds.get(event.refId) ?? 1) + 1);
  }
  return rounds ?? previous;
}

function deriveRunning(events: LedgerEvent[], base: Record<string, AgentRun> = {}): Record<string, AgentRun> {
  const running = { ...base };
  for (const event of events) {
    if (event.kind === "run.started") {
      running[event.actor] = {
        runId: String(event.payload.runId ?? ""),
        sliceId: ((event.payload.itemId ?? event.payload.sliceId) as string | null) ?? null,
        startedAt: event.at,
      };
    } else if (event.kind === "run.finished" || (event.kind as string) === "run.cancelled") {
      // run.cancelled is filed by whoever cancelled; the member is in payload.agentId.
      const agent = typeof event.payload.agentId === "string" ? event.payload.agentId : event.actor;
      if (running[agent]?.runId === event.payload.runId) delete running[agent];
    }
  }
  return running;
}

export class SocietyStore {
  private state: SocietyState = {
    connection: "connecting",
    demo: false,
    loaded: false,
    error: null,
    items: new Map(),
    agents: [],
    briefings: [],
    events: [],
    decisionRounds: new Map(),
    lastSeq: 0,
    running: {},
    runs: {},
    memberTally: {},
    loopSupport: "unknown",
    autonomyLedger: EMPTY_AUTONOMY,
    autonomy: null,
    worktreeConfig: null,
    budget: null,
    autonomySupport: "unknown",
  };
  private listeners = new Set<Listener>();
  private budgetTimer: ReturnType<typeof setTimeout> | null = null;
  private autonomyPoll: ReturnType<typeof setInterval> | null = null;
  private autonomyChannel: BroadcastChannel | null = null;
  private lastAutonomyRead = 0;
  private readonly onPageBack = () => {
    if (document.visibilityState === "visible" && Date.now() - this.lastAutonomyRead > 2000) void this.refreshAutonomy();
  };
  private fxListeners = new Set<FxListener>();
  private source: StreamLike | null = null;
  private agentsTimer: ReturnType<typeof setTimeout> | null = null;
  private pending: LedgerEvent[] = [];
  private bootstrapped = false;
  private catchingUp = false;
  private boardTimer: ReturnType<typeof setTimeout> | null = null;
  private briefingTimer: ReturnType<typeof setTimeout> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private catchUpTimer: ReturnType<typeof setTimeout> | null = null;
  private catchUpDelay = 1000;
  private retryDelay = 1000;
  private stopped = false;

  getState = (): SocietyState => this.state;

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** Live (not historical) events, in seq order, for transient visual effects. */
  onLiveEvent(listener: FxListener): () => void {
    this.fxListeners.add(listener);
    return () => this.fxListeners.delete(listener);
  }

  private set(patch: Partial<SocietyState>): void {
    if (patch.agents) setKnownAgents(patch.agents);
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }

  start(): void {
    this.stopped = false;
    this.connect();
    this.watchAutonomy();
  }

  stop(): void {
    this.stopped = true;
    this.source?.close();
    this.source = null;
    for (const timer of [this.boardTimer, this.briefingTimer, this.retryTimer, this.catchUpTimer, this.agentsTimer, this.budgetTimer]) {
      if (timer) clearTimeout(timer);
    }
    if (this.autonomyPoll) clearInterval(this.autonomyPoll);
    this.autonomyPoll = null;
    this.autonomyChannel?.close();
    this.autonomyChannel = null;
    if (typeof window !== "undefined") {
      window.removeEventListener("focus", this.onPageBack);
      document.removeEventListener("visibilitychange", this.onPageBack);
    }
  }

  private connect(): void {
    this.source?.close();
    const source = openStream("/api/events/stream");
    this.source = source;

    // The kernel has sent a named `ready` frame; a kernel that only opens the stream (or sends a
    // comment) must work too. Whichever comes first starts us, once per connection.
    let started = false;
    const onReady = () => {
      if (started || this.source !== source) return;
      started = true;
      this.retryDelay = 1000;
      if (!this.bootstrapped) {
        void this.bootstrap();
      } else {
        // Reconnected: anything emitted while we were away is fetched from the ledger.
        void this.catchUp(true);
      }
    };
    source.addEventListener("ready", onReady);
    source.addEventListener("open", onReady);
    for (const kind of [...LEDGER_KINDS, ...LOOP_EVENT_KINDS]) {
      source.addEventListener(kind, (message) => {
        try {
          this.receive(JSON.parse(message.data) as LedgerEvent);
        } catch {
          /* malformed frame: the next catch-up will recover it from the ledger */
        }
      });
    }
    source.onerror = () => {
      if (this.stopped || this.source !== source) return;
      // Native retries reopen the same EventSource, possibly against a different kernel.
      started = false;
      this.set({ connection: this.state.loaded ? "reconnecting" : "connecting" });
      if (source.readyState === 2 /* EventSource.CLOSED */) {
        this.retryTimer = setTimeout(() => this.connect(), this.retryDelay);
        this.retryDelay = Math.min(this.retryDelay * 2, 15_000);
        if (this.retryDelay >= 8000) this.set({ connection: "offline" });
      }
    };
  }

  private async bootstrap(): Promise<void> {
    try {
      const [agents, items, briefings, nodes, health] = await Promise.all([
        api.agents(), api.board(), api.briefings(), api.keel(), api.health(),
      ]);
      const history: LedgerEvent[] = [];
      let after = 0;
      for (;;) {
        const page = await api.events(after, 500);
        history.push(...page);
        if (page.length < 500) break;
        after = page[page.length - 1]!.seq;
      }
      const lastSeq = history.at(-1)?.seq ?? 0;
      const structure = nodes ? applyKeelEvents(new Map(nodes.map((node) => [node.itemId, node])), history) : null;
      const board = boardSnapshot(items, structure);
      this.bootstrapped = true;
      this.set({
        loaded: true,
        demo: health.demo === true,
        error: null,
        connection: "live",
        agents,
        items: board,
        briefings,
        events: history.slice(-EVENT_WINDOW),
        decisionRounds: decisionRounds(history),
        lastSeq,
        running: deriveRunning(history),
        runs: foldRuns(history),
        memberTally: foldTally(history),
        autonomyLedger: foldAutonomy(history),
      });
      if (structure && [...structure.keys()].some((itemId) => !board.has(itemId))) this.scheduleBoard();
      this.flushPending();
      void this.probeLoop();
      void this.refreshAutonomy();
    } catch (err) {
      this.set({ error: err instanceof Error ? err.message : String(err), connection: "offline" });
      this.retryTimer = setTimeout(() => void this.bootstrap(), 3000);
    }
  }

  private receive(event: LedgerEvent): void {
    if (!this.bootstrapped || this.catchingUp) {
      this.pending.push(event);
      return;
    }
    if (event.seq <= this.state.lastSeq) return;
    if (event.seq > this.state.lastSeq + 1) {
      this.pending.push(event);
      void this.catchUp(false);
      return;
    }
    this.apply([event], true);
  }

  private flushPending(): void {
    const queued = this.pending.sort((a, b) => a.seq - b.seq);
    this.pending = [];
    const fresh = queued.filter((event, index) => event.seq > this.state.lastSeq && queued[index - 1]?.seq !== event.seq);
    if (fresh.length === 0) return;
    if (fresh[0]!.seq > this.state.lastSeq + 1) {
      this.pending = fresh;
      void this.catchUp(false);
      return;
    }
    this.apply(fresh, true);
  }

  private async catchUp(refreshSnapshots: boolean): Promise<void> {
    if (this.catchingUp) return;
    this.catchingUp = true;
    if (this.catchUpTimer) clearTimeout(this.catchUpTimer);
    this.catchUpTimer = null;
    let failed = false;
    try {
      if (refreshSnapshots && this.state.lastSeq > 0) {
        // Same ledger? The event we last saw must still be there with the same id.
        const known = this.state.events.at(-1);
        const [probe] = await api.events(this.state.lastSeq - 1, 1);
        if (!probe || (known && probe.id !== known.id)) {
          this.catchingUp = false;
          this.bootstrapped = false;
          this.pending = [];
          this.set({ lastSeq: 0, events: [], decisionRounds: new Map(), running: {}, runs: {}, memberTally: {}, autonomyLedger: EMPTY_AUTONOMY });
          await this.bootstrap();
          return;
        }
      }
      for (;;) {
        const page = await api.events(this.state.lastSeq, 500);
        if (page.length > 0) this.apply(page, true);
        if (page.length < 500) break;
      }
      if (refreshSnapshots) {
        const [agents, items, briefings, nodes, health] = await Promise.all([
          api.agents(), api.board(), api.briefings(), this.state.items.keelNodes ? undefined : api.keel(), api.health(),
        ]);
        const structure = nodes ? new Map(nodes.map((node) => [node.itemId, node])) : this.state.items.keelNodes;
        this.set({ agents, items: boardSnapshot(items, structure), briefings, demo: health.demo === true });
        void this.refreshAutonomy();
      }
      this.catchUpDelay = 1000;
      this.set({ connection: "live", error: null });
    } catch (err) {
      // The stream is back but the kernel did not answer: keep saying so and try again, backing off.
      failed = true;
      this.set({ connection: "reconnecting", error: err instanceof Error ? err.message : String(err) });
    } finally {
      this.catchingUp = false;
      if (failed && !this.stopped) {
        this.catchUpTimer = setTimeout(() => void this.catchUp(refreshSnapshots), this.catchUpDelay);
        this.catchUpDelay = Math.min(this.catchUpDelay * 2, 15_000);
      }
      this.flushPending();
    }
  }

  private apply(batch: LedgerEvent[], live: boolean): void {
    const fresh = batch.filter((event) => event.seq > this.state.lastSeq).sort((a, b) => a.seq - b.seq);
    if (fresh.length === 0) return;
    const events = [...this.state.events, ...fresh].slice(-EVENT_WINDOW);
    const board = this.state.items;
    const structure = board.keelNodes && applyKeelEvents(board.keelNodes, fresh);
    this.set({
      items: structure === board.keelNodes ? board : Object.assign(new Map(board), { keelNodes: structure }),
      events,
      lastSeq: fresh.at(-1)!.seq,
      decisionRounds: decisionRounds(fresh, this.state.decisionRounds),
      running: deriveRunning(fresh, this.state.running),
      runs: foldRuns(fresh, this.state.runs),
      memberTally: foldTally(fresh, this.state.memberTally),
      autonomyLedger: foldAutonomy(fresh, this.state.autonomyLedger),
      connection: "live",
    });
    if (fresh.some((event) => BOARD_KINDS.has(event.kind))) this.scheduleBoard();
    if (fresh.some((event) => RUN_KINDS.has(event.kind))) this.scheduleAgents();
    if (fresh.some((event) => BUDGET_KINDS.has(event.kind))) this.scheduleBudget();
    if (fresh.some((event) => BRIEFING_KINDS.has(event.kind))) this.scheduleBriefings();
    if (live) {
      for (const event of fresh) for (const listener of this.fxListeners) listener(event);
    }
  }

  private scheduleBoard(): void {
    if (this.boardTimer) return;
    this.boardTimer = setTimeout(async () => {
      this.boardTimer = null;
      try {
        const items = await api.board();
        this.set({ items: boardSnapshot(items, this.state.items.keelNodes) });
      } catch {
        /* keep the last snapshot; the next event retries */
      }
    }, 120);
  }

  private scheduleBriefings(): void {
    if (this.briefingTimer) return;
    this.briefingTimer = setTimeout(async () => {
      this.briefingTimer = null;
      try {
        this.set({ briefings: await api.briefings() });
      } catch {
        /* keep the last snapshot */
      }
    }, 120);
  }


  private scheduleAgents(): void {
    if (this.agentsTimer) return;
    this.agentsTimer = setTimeout(async () => {
      this.agentsTimer = null;
      try {
        this.set({ agents: await api.agents() });
      } catch {
        /* keep the last snapshot */
      }
    }, 150);
  }

  /** One cheap read tells whether the core-loop routes exist; a 404 greys out the loop controls. */
  private async probeLoop(): Promise<void> {
    try {
      await api.runs({ limit: 1 });
      this.set({ loopSupport: "yes" });
    } catch (err) {
      if (err instanceof ApiError && err.unsupported) this.set({ loopSupport: "no" });
    }
  }


  async refreshAutonomy(): Promise<void> {
    this.lastAutonomyRead = Date.now();
    try {
      const [config, budget] = await Promise.all([api.autonomyConfig(), api.budget()]);
      const next = { autonomy: config.autonomy, worktreeConfig: config.worktree ?? null, budget, autonomySupport: "yes" as const };
      const s = this.state;
      // Polled: skip the re-render when nothing moved.
      if (s.autonomySupport === "yes" && JSON.stringify([s.autonomy, s.worktreeConfig, s.budget]) === JSON.stringify([next.autonomy, next.worktreeConfig, next.budget])) return;
      this.set(next);
    } catch (err) {
      if (err instanceof ApiError && err.unsupported) this.set({ autonomySupport: "no" });
    }
  }

  /**
   * The kernel changes autonomy settings and budget limits without a ledger event, so another tab (or
   * the CLI) can change them under us. Tabs of this browser tell each other on save; for the rest,
   * re-read when the page comes back to the front and every 15 s while it is visible. Wall time keeps
   * running with nothing in the ledger either, so this poll also keeps the time budget current.
   */
  private watchAutonomy(): void {
    if (typeof window === "undefined" || this.autonomyPoll) return;
    window.addEventListener("focus", this.onPageBack);
    document.addEventListener("visibilitychange", this.onPageBack);
    this.autonomyPoll = setInterval(() => {
      if (this.state.agents.some(agent => agent.unavailable && agent.unavailable.until <= Date.now())) this.scheduleAgents();
      if (this.bootstrapped && this.state.autonomySupport !== "no" && document.visibilityState === "visible") void this.refreshAutonomy();
    }, AUTONOMY_POLL_MS);
    if (typeof BroadcastChannel !== "undefined") {
      this.autonomyChannel = new BroadcastChannel("keel-autonomy");
      this.autonomyChannel.onmessage = () => {
        if (this.bootstrapped) void this.refreshAutonomy();
      };
    }
  }

  /** Saved here; the other tabs of this browser re-read. */
  private announceAutonomy(): void {
    try {
      this.autonomyChannel?.postMessage("changed");
    } catch {
      /* closed channel: polling still catches up */
    }
  }

  setAutonomy(config: { autonomy: AutonomyConfig; worktree?: WorktreeConfig }): void {
    this.set({ autonomy: config.autonomy, worktreeConfig: config.worktree ?? this.state.worktreeConfig });
    this.announceAutonomy();
  }

  setBudget(budget: BudgetSnapshot): void {
    this.set({ budget });
    this.announceAutonomy();
  }

  markAutonomyUnsupported(): void {
    if (this.state.autonomySupport !== "no") this.set({ autonomySupport: "no" });
  }

  private scheduleBudget(): void {
    if (this.budgetTimer || this.state.autonomySupport === "no") return;
    this.budgetTimer = setTimeout(async () => {
      this.budgetTimer = null;
      try {
        this.set({ budget: await api.budget() });
      } catch {
        /* keep the last snapshot */
      }
    }, 200);
  }

  /** An action came back 404: the kernel predates the loop, so stop offering it. */
  markLoopUnsupported(): void {
    if (this.state.loopSupport !== "no") this.set({ loopSupport: "no" });
  }

  /** Show a card the kernel just returned before the next board refresh arrives. */
  showItem(item: BoardItem): void {
    if (this.state.items.has(item.id)) return;
    const items = Object.assign(new Map(this.state.items), { keelNodes: this.state.items.keelNodes });
    items.set(item.id, item);
    this.set({ items });
  }

  /** Optimistically refresh after a human action instead of waiting for the next event. */
  refreshNow(): void {
    this.scheduleBoard();
    this.scheduleBriefings();
    this.scheduleAgents();
    this.scheduleBudget();
  }
}

export const society = new SocietyStore();

export function useSociety<T>(selector: (state: SocietyState) => T): T {
  return useSyncExternalStore(society.subscribe, () => selector(society.getState()));
}
