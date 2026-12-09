import { EventEmitter } from "node:events";
import type { LedgerEvent } from "@keel/shared";

export class KernelEventBus {
  private readonly emitter = new EventEmitter();

  constructor() {
    this.emitter.setMaxListeners(100);
  }

  publish(event: LedgerEvent): void {
    this.emitter.emit("event", event);
    this.emitter.emit(event.kind, event);
  }

  subscribeAll(listener: (event: LedgerEvent) => void): () => void {
    this.emitter.on("event", listener);
    return () => this.emitter.off("event", listener);
  }

  subscribe(kind: LedgerEvent["kind"], listener: (event: LedgerEvent) => void): () => void {
    this.emitter.on(kind, listener);
    return () => this.emitter.off(kind, listener);
  }
}
