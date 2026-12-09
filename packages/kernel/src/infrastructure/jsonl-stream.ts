export interface JsonlLineEvent {
  raw: string;
  parsed: Record<string, unknown> | null;
}

export class JsonlStreamParser {
  private readonly decoder = new TextDecoder("utf-8", { fatal: false });
  private readonly maxLineBytes: number;
  private buffer = "";
  private lineOverflowed = false;

  constructor(maxLineBytes = 256 * 1024) {
    this.maxLineBytes = maxLineBytes;
  }

  push(chunk: Buffer | Uint8Array): JsonlLineEvent[] {
    const text = this.decoder.decode(chunk, { stream: true });
    return this.consume(text);
  }

  flush(): JsonlLineEvent[] {
    const tail = this.decoder.decode();
    const events = this.consume(tail);
    if (this.buffer.length > 0 && !this.lineOverflowed) {
      const line = this.buffer.endsWith("\r") ? this.buffer.slice(0, -1) : this.buffer;
      if (line.length > 0) {
        events.push(this.parseLine(line));
      }
    }
    this.buffer = "";
    this.lineOverflowed = false;
    return events;
  }

  private consume(text: string): JsonlLineEvent[] {
    const events: JsonlLineEvent[] = [];
    let start = 0;

    for (let i = 0; i < text.length; i++) {
      if (text.charCodeAt(i) === 10) {
        // '\n'
        const segment = text.slice(start, i);
        if (!this.lineOverflowed) {
          this.appendSegment(segment);
          if (!this.lineOverflowed) {
            const line = this.buffer.endsWith("\r") ? this.buffer.slice(0, -1) : this.buffer;
            if (line.length > 0) {
              events.push(this.parseLine(line));
            }
          }
        }
        this.buffer = "";
        this.lineOverflowed = false;
        start = i + 1;
      }
    }

    if (start < text.length && !this.lineOverflowed) {
      this.appendSegment(text.slice(start));
    }

    return events;
  }

  private appendSegment(segment: string): void {
    if (Buffer.byteLength(this.buffer, "utf8") + Buffer.byteLength(segment, "utf8") > this.maxLineBytes) {
      this.lineOverflowed = true;
      this.buffer = "";
      return;
    }
    this.buffer += segment;
  }

  private parseLine(line: string): JsonlLineEvent {
    try {
      const parsed: unknown = JSON.parse(line);
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        return { raw: line, parsed: parsed as Record<string, unknown> };
      }
      return { raw: line, parsed: null };
    } catch {
      return { raw: line, parsed: null };
    }
  }
}
