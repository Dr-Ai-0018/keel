import { redactHostSecrets } from "../infrastructure/process-runner.ts";
import type { BlackboardService } from "./blackboard.ts";

/** Longest prompt or output text kept in the run record, in characters. */
export const MAX_STORED_RUN_TEXT = 200_000;

/**
 * Hide host secrets and keep the beginning and end of long text, so a run record
 * never stores keys or grows without limit.
 */
export function storedRunText(text: string, maxLength = MAX_STORED_RUN_TEXT): string {
  const redacted = redactHostSecrets(text);
  if (redacted.length <= maxLength) return redacted;
  const half = Math.floor(maxLength / 2);
  const omitted = redacted.length - half * 2;
  return `${redacted.slice(0, half)}\n\n…中间省略了 ${omitted} 字…\n\n${redacted.slice(-half)}`;
}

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
