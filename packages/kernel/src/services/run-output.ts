import type { BlackboardService } from "./blackboard.ts";

/** Flush periodically for live readers, and cap buffered text during fast output. */
export class RunOutputBuffer {
  private text = "";
  private kind = "";
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly board: BlackboardService;
  private readonly agentId: string;
  private readonly runId: string;
  private readonly itemId: string | null;
  private readonly flushIntervalMs: number;
  private readonly maxTextLength: number;

  constructor(
    board: BlackboardService,
    agentId: string,
    runId: string,
    itemId: string | null,
    flushIntervalMs = 100,
    maxTextLength = 8192,
  ) {
    this.board = board;
    this.agentId = agentId;
    this.runId = runId;
    this.itemId = itemId;
    this.flushIntervalMs = flushIntervalMs;
    this.maxTextLength = maxTextLength;
  }

  push(event: { kind: string; text?: string }): void {
    if (!event.text) return;
    if (this.text && event.kind !== this.kind) this.flush();
    this.kind = event.kind;
    this.text += event.text;
    if (this.text.length >= this.maxTextLength) {
      this.flush();
    } else if (!this.timer) {
      this.timer = setTimeout(() => this.flush(), this.flushIntervalMs);
      this.timer.unref();
    }
  }

  flush(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.text) return;
    const text = this.text;
    this.text = "";
    this.board.appendEvent(this.agentId, "run.output", {
      runId: this.runId, streamKind: this.kind, text,
    }, this.itemId);
  }
}
