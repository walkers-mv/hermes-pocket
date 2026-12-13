/**
 * Incremental Server-Sent Events parser (https://html.spec.whatwg.org/multipage/server-sent-events.html).
 * Feed it text chunks in any split; it emits complete events. Pure — no I/O.
 */
export type SSEEvent = {
  event: string;
  data: string;
  id?: string;
};

export class SSEParser {
  private buffer = '';
  private eventName = '';
  private dataLines: string[] = [];
  private lastId: string | undefined;
  private sawBOM = false;

  /** Last `id:` seen, for Last-Event-ID on reconnect. */
  get lastEventId(): string | undefined {
    return this.lastId;
  }

  push(chunk: string): SSEEvent[] {
    if (!this.sawBOM) {
      if (chunk.charCodeAt(0) === 0xfeff) chunk = chunk.slice(1);
      if (chunk.length) this.sawBOM = true;
    }
    this.buffer += chunk;
    const out: SSEEvent[] = [];
    // Split on CRLF, LF or CR. Keep a trailing partial line in the buffer.
    // A lone trailing CR might be the first half of CRLF, so hold it back too.
    let start = 0;
    for (let i = 0; i < this.buffer.length; i++) {
      const c = this.buffer[i];
      if (c !== '\n' && c !== '\r') continue;
      if (c === '\r' && i === this.buffer.length - 1) break;
      const line = this.buffer.slice(start, i);
      if (c === '\r' && this.buffer[i + 1] === '\n') i++;
      start = i + 1;
      const ev = this.line(line);
      if (ev) out.push(ev);
    }
    this.buffer = this.buffer.slice(start);
    return out;
  }

  /** Flush at end of stream. Per spec an unterminated event is discarded. */
  end(): SSEEvent[] {
    this.buffer = '';
    this.eventName = '';
    this.dataLines = [];
    return [];
  }

  private line(line: string): SSEEvent | null {
    if (line === '') return this.dispatch();
    if (line.startsWith(':')) return null; // comment / keepalive
    const colon = line.indexOf(':');
    let field = line;
    let value = '';
    if (colon !== -1) {
      field = line.slice(0, colon);
      value = line.slice(colon + 1);
      if (value.startsWith(' ')) value = value.slice(1);
    }
    switch (field) {
      case 'event':
        this.eventName = value;
        break;
      case 'data':
        this.dataLines.push(value);
        break;
      case 'id':
        if (!value.includes('\0')) this.lastId = value;
        break;
      default:
        break; // `retry` and unknown fields ignored
    }
    return null;
  }

  private dispatch(): SSEEvent | null {
    const name = this.eventName;
    const lines = this.dataLines;
    this.eventName = '';
    this.dataLines = [];
    if (lines.length === 0) return null;
    return { event: name || 'message', data: lines.join('\n'), id: this.lastId };
  }
}
