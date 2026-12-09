import { useSyncExternalStore } from "react";
import type { AgentDescriptor, BoardItem, LedgerEvent, SecretaryBriefing } from "@keel/shared";
import { api } from "../lib/api";
import { LEDGER_KINDS } from "../lib/labels";

export type ConnectionState = "connecting" | "live" | "reconnecting" | "offline";

export interface AgentRun {
  runId: string;
  sliceId: string | null;
  startedAt: string;
}

export interface SocietyState {
  connection: ConnectionState;
  loaded: boolean;
  error: string | null;
  items: Map<string, BoardItem>;
  agents: AgentDescriptor[];
  briefings: SecretaryBriefing[];
  /** Most recent ledger events, ascending by seq. */
  events: LedgerEvent[];
  lastSeq: number;
  running: Record<string, AgentRun>;
}

const EVENT_WINDOW = 400;
const BOARD_KINDS = new Set<string>([
  "intent.set",
  "item.created",
  "item.amended",
  "item.superseded",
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

function deriveRunning(events: LedgerEvent[], base: Record<string, AgentRun> = {}): Record<string, AgentRun> {
  const running = { ...base };
  for (const event of events) {
    if (event.kind === "run.started") {
      running[event.actor] = {
        runId: String(event.payload.runId ?? ""),
        sliceId: (event.payload.sliceId as string | null) ?? null,
        startedAt: event.at,
      };
    } else if (event.kind === "run.finished" && running[event.actor]?.runId === event.payload.runId) {
      delete running[event.actor];
    }
  }
  return running;
}

export class SocietyStore {
  private state: SocietyState = {
    connection: "connecting",
    loaded: false,
    error: null,
    items: new Map(),
    agents: [],
    briefings: [],
    events: [],
    lastSeq: 0,
    running: {},
  };
  private listeners = new Set<Listener>();
  private fxListeners = new Set<FxListener>();
  private source: EventSource | null = null;
  private pending: LedgerEvent[] = [];
  private bootstrapped = false;
  private catchingUp = false;
  private boardTimer: ReturnType<typeof setTimeout> | null = null;
  private briefingTimer: ReturnType<typeof setTimeout> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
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
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }

  start(): void {
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.source?.close();
    this.source = null;
    for (const timer of [this.boardTimer, this.briefingTimer, this.retryTimer]) {
      if (timer) clearTimeout(timer);
    }
  }

  private connect(): void {
    this.source?.close();
    const source = new EventSource("/api/events/stream");
    this.source = source;

    source.addEventListener("ready", () => {
      this.retryDelay = 1000;
      if (!this.bootstrapped) {
        void this.bootstrap();
      } else {
        // Reconnected: anything emitted while we were away is fetched from the ledger.
        void this.catchUp(true);
      }
    });
    for (const kind of LEDGER_KINDS) {
      source.addEventListener(kind, (message) => {
        try {
          this.receive(JSON.parse((message as MessageEvent<string>).data) as LedgerEvent);
        } catch {
          /* malformed frame: the next catch-up will recover it from the ledger */
        }
      });
    }
    source.onerror = () => {
      if (this.stopped) return;
      this.set({ connection: this.state.loaded ? "reconnecting" : "connecting" });
      if (source.readyState === EventSource.CLOSED) {
        this.retryTimer = setTimeout(() => this.connect(), this.retryDelay);
        this.retryDelay = Math.min(this.retryDelay * 2, 15_000);
        if (this.retryDelay >= 8000) this.set({ connection: "offline" });
      }
    };
  }

  private async bootstrap(): Promise<void> {
    try {
      const [agents, items, briefings] = await Promise.all([api.agents(), api.board(), api.briefings()]);
      const history: LedgerEvent[] = [];
      let after = 0;
      for (;;) {
        const page = await api.events(after, 500);
        history.push(...page);
        if (page.length < 500) break;
        after = page[page.length - 1]!.seq;
      }
      const lastSeq = history.at(-1)?.seq ?? 0;
      this.bootstrapped = true;
      this.set({
        loaded: true,
        error: null,
        connection: "live",
        agents,
        items: new Map(items.map((item) => [item.id, item])),
        briefings,
        events: history.slice(-EVENT_WINDOW),
        lastSeq,
        running: deriveRunning(history),
      });
      this.flushPending();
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
    try {
      if (refreshSnapshots && this.state.lastSeq > 0) {
        // Same ledger? The event we last saw must still be there with the same id.
        const known = this.state.events.at(-1);
        const [probe] = await api.events(this.state.lastSeq - 1, 1);
        if (!probe || (known && probe.id !== known.id)) {
          this.catchingUp = false;
          this.bootstrapped = false;
          this.pending = [];
          this.set({ lastSeq: 0, events: [], running: {} });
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
        const [agents, items, briefings] = await Promise.all([api.agents(), api.board(), api.briefings()]);
        this.set({ agents, items: new Map(items.map((item) => [item.id, item])), briefings });
      }
      this.set({ connection: "live", error: null });
    } catch (err) {
      this.set({ error: err instanceof Error ? err.message : String(err) });
    } finally {
      this.catchingUp = false;
      this.flushPending();
    }
  }

  private apply(batch: LedgerEvent[], live: boolean): void {
    const fresh = batch.filter((event) => event.seq > this.state.lastSeq).sort((a, b) => a.seq - b.seq);
    if (fresh.length === 0) return;
    const events = [...this.state.events, ...fresh].slice(-EVENT_WINDOW);
    this.set({
      events,
      lastSeq: fresh.at(-1)!.seq,
      running: deriveRunning(fresh, this.state.running),
      connection: "live",
    });
    if (fresh.some((event) => BOARD_KINDS.has(event.kind))) this.scheduleBoard();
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
        this.set({ items: new Map(items.map((item) => [item.id, item])) });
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

  /** Optimistically refresh after a human action instead of waiting for the next event. */
  refreshNow(): void {
    this.scheduleBoard();
    this.scheduleBriefings();
  }
}

export const society = new SocietyStore();

export function useSociety<T>(selector: (state: SocietyState) => T): T {
  return useSyncExternalStore(society.subscribe, () => selector(society.getState()));
}
