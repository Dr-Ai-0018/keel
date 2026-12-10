/**
 * The wire under `api` and the event stream.
 *
 * With `?loop=mock` in the address, requests and the ledger stream go to an in-page fake
 * kernel (src/loop/mock-kernel.ts) that speaks the §12 core-loop API. Everything above this
 * file is the same code in both modes, so switching to the real kernel changes nothing else.
 */
import type { LedgerEvent } from "@keel/shared";

export const LOOP_MOCK = typeof window !== "undefined" && new URLSearchParams(window.location.search).get("loop") === "mock";

type MockKernel = typeof import("../loop/mock-kernel").mockKernel;
let mock: Promise<MockKernel> | null = null;
function loadMock(): Promise<MockKernel> {
  mock ??= import("../loop/mock-kernel").then((m) => m.mockKernel);
  return mock;
}

export function transportFetch(path: string, init: RequestInit): Promise<Response> {
  if (!LOOP_MOCK) return fetch(path, init);
  return loadMock().then((kernel) => kernel.fetch(path, init));
}

/** The subset of EventSource the store uses. */
export interface StreamLike {
  readonly readyState: number;
  onerror: ((event: Event) => void) | null;
  addEventListener(type: string, listener: (message: MessageEvent<string>) => void): void;
  close(): void;
}

class MockStream implements StreamLike {
  readyState = 0;
  onerror: ((event: Event) => void) | null = null;
  private listeners = new Map<string, Array<(message: MessageEvent<string>) => void>>();
  private unsubscribe: (() => void) | null = null;
  private closed = false;

  constructor() {
    void loadMock().then((kernel) => {
      if (this.closed) return;
      this.readyState = 1;
      this.unsubscribe = kernel.subscribe((event: LedgerEvent) => this.emit(event.kind, JSON.stringify(event)));
      this.emit("ready", JSON.stringify({ ok: true }));
    });
  }

  private emit(type: string, data: string): void {
    for (const listener of this.listeners.get(type) ?? []) listener(new MessageEvent(type, { data }));
  }

  addEventListener(type: string, listener: (message: MessageEvent<string>) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  close(): void {
    this.closed = true;
    this.readyState = 2;
    this.unsubscribe?.();
  }
}

export function openStream(path: string): StreamLike {
  if (LOOP_MOCK) return new MockStream();
  return new EventSource(path) as unknown as StreamLike;
}
