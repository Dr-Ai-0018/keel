import type { LedgerEvent, RunResult } from "@keel/shared";
import type { BlackboardService } from "./blackboard.ts";
import type { KernelEventBus } from "./event-bus.ts";
import type { RuntimeService } from "./runtime.ts";

export interface MailDispatcherOptions {
  enabled?: boolean;
  maxAutoWakeHops?: number;
}

export class MailAutoWakeDispatcher {
  private readonly board: BlackboardService;
  private readonly bus: KernelEventBus;
  private readonly runtime: RuntimeService;
  private enabled: boolean;
  private readonly maxAutoWakeHops: number;
  private readonly queues = new Map<string, Promise<void>>();
  private readonly pendingPromises = new Set<Promise<void>>();
  private readonly unsub: () => void;

  constructor(
    board: BlackboardService,
    bus: KernelEventBus,
    runtime: RuntimeService,
    options: MailDispatcherOptions = {},
  ) {
    this.board = board;
    this.bus = bus;
    this.runtime = runtime;
    this.enabled = options.enabled ?? true;
    this.maxAutoWakeHops = options.maxAutoWakeHops ?? 4;
    this.unsub = this.bus.subscribe("mail.sent", (event) => {
      this.handleMailEvent(event);
    });
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
  }

  dispose(): void {
    this.unsub();
  }

  async waitIdle(): Promise<void> {
    while (this.pendingPromises.size > 0) {
      await Promise.allSettled([...this.pendingPromises]);
    }
  }

  private handleMailEvent(event: LedgerEvent): void {
    if (!this.enabled) {
      return;
    }
    const to = typeof event.payload.to === "string" ? event.payload.to : "";
    const from = typeof event.payload.from === "string" ? event.payload.from : event.actor;
    const hop = typeof event.payload.hop === "number" ? event.payload.hop : 0;
    if (!to || to === from) {
      return;
    }

    const registered = this.runtime.listAgents().find((a) => a.id === to);
    if (!registered || registered.role === "secretary") {
      return;
    }

    if (hop >= this.maxAutoWakeHops) {
      const refId = event.refId;
      if (refId && this.board.getItem(refId)) {
        this.board.flagBlocked(
          refId,
          "keel-dispatcher",
          `定向邮件自动唤醒达到最大跳数上限 (${this.maxAutoWakeHops})，已熔断防死循环，请人工过目。`,
        );
      } else {
        this.board.appendEvent(
          "keel-dispatcher",
          "task.blocked",
          {
            title: `定向邮件链 (${from} -> ${to})`,
            reason: `定向邮件自动唤醒达到最大跳数上限 (${this.maxAutoWakeHops})，已熔断防死循环。`,
          },
          refId,
        );
      }
      return;
    }

    const subject = String(event.payload.subject ?? "");
    const body = String(event.payload.body ?? "");
    const wakePrompt = [
      `You received a direct mail from ${from} (hop=${hop}/${this.maxAutoWakeHops}).`,
      `Subject: ${subject}`,
      `Body: ${body}`,
      `Respond concisely or update the shared blackboard as needed.`,
    ].join("\n");

    const prev = this.queues.get(to) ?? Promise.resolve();
    const next = prev
      .catch(() => undefined)
      .then(async (): Promise<RunResult | void> => {
        await this.runtime.invokeAgent(to, wakePrompt, {
          sliceId: event.refId ?? undefined,
        });
      });

    const tracked = next.then(() => undefined, () => undefined);
    this.queues.set(to, tracked);
    this.pendingPromises.add(tracked);
    tracked.finally(() => {
      this.pendingPromises.delete(tracked);
      if (this.queues.get(to) === tracked) {
        this.queues.delete(to);
      }
    });
  }
}
