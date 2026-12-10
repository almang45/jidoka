/**
 * Parser for the tmux control-mode protocol (`tmux -C`), see "CONTROL MODE" in tmux(1).
 * Pure byte/line handling with no I/O, so the bridge in tmuxControl.ts stays about lifecycle.
 */

const BACKSLASH = 0x5c;
const NEWLINE = 0x0a;

export type ControlEvent =
  | { kind: "output"; paneId: string; data: Buffer }
  | { kind: "block"; ok: boolean; fromClient: boolean; lines: string[] }
  | { kind: "exit"; reason: string }
  | { kind: "session-changed"; sessionId: string; name: string }
  | { kind: "session-window-changed"; sessionId: string; windowId: string }
  | { kind: "window-pane-changed"; windowId: string; paneId: string }
  | { kind: "layout-change"; windowId: string }
  | { kind: "pane-mode-changed"; paneId: string }
  | { kind: "pause"; paneId: string }
  | { kind: "continue"; paneId: string }
  | { kind: "other"; name: string };

export class ControlProtocolError extends Error {}

function isOctalDigit(byte: number | undefined): boolean {
  return byte !== undefined && byte >= 0x30 && byte <= 0x37;
}

/** tmux escapes bytes < 0x20 and backslash as \ooo; everything else (including UTF-8) is raw. */
export function decodeOctalEscapes(input: Buffer): Buffer {
  if (!input.includes(BACKSLASH)) return input;
  const out = Buffer.allocUnsafe(input.length);
  let w = 0;
  for (let i = 0; i < input.length; i++) {
    const b = input[i];
    if (b === BACKSLASH && isOctalDigit(input[i + 1]) && isOctalDigit(input[i + 2]) && isOctalDigit(input[i + 3])) {
      out[w++] = ((input[i + 1] - 0x30) << 6) | ((input[i + 2] - 0x30) << 3) | (input[i + 3] - 0x30);
      i += 3;
    } else {
      out[w++] = b;
    }
  }
  return out.subarray(0, w);
}

/** Splits a header like "%output %3 " off the payload without decoding the payload as text. */
function splitHeader(line: Buffer, fields: number): { header: string[]; rest: Buffer } | null {
  let pos = 0;
  const header: string[] = [];
  for (let n = 0; n < fields; n++) {
    const space = line.indexOf(0x20, pos);
    if (space === -1) return null;
    header.push(line.toString("latin1", pos, space));
    pos = space + 1;
  }
  return { header, rest: line.subarray(pos) };
}

interface OpenBlock {
  time: string;
  number: string;
  fromClient: boolean;
  lines: string[];
  bytes: number;
}

export class ControlProtocolParser {
  private pending: Buffer[] = [];
  private pendingBytes = 0;
  private block: OpenBlock | null = null;

  constructor(
    private readonly onEvent: (event: ControlEvent) => void,
    /** Upper bound for one protocol line and for one command reply, so a runaway stream cannot exhaust memory. */
    private readonly maxBytes: number
  ) {}

  /** Feed raw stdout bytes; lines may be split across chunks arbitrarily. */
  feed(chunk: Buffer): void {
    let start = 0;
    for (;;) {
      const nl = chunk.indexOf(NEWLINE, start);
      if (nl === -1) break;
      const piece = chunk.subarray(start, nl);
      let line = piece;
      if (this.pending.length > 0) {
        this.pending.push(piece);
        line = Buffer.concat(this.pending);
        this.pending = [];
        this.pendingBytes = 0;
      }
      this.handleLine(line);
      start = nl + 1;
    }
    if (start < chunk.length) {
      const tail = chunk.subarray(start);
      this.pendingBytes += tail.length;
      if (this.pendingBytes > this.maxBytes) {
        throw new ControlProtocolError(`control-mode line exceeds ${this.maxBytes} bytes`);
      }
      // Copy: the stream may reuse the chunk's memory after this callback returns.
      this.pending.push(Buffer.from(tail));
    }
  }

  private handleLine(line: Buffer): void {
    if (this.block) {
      this.handleBlockLine(line);
      return;
    }
    if (line[0] !== 0x25 /* % */) {
      // Only %-prefixed notifications appear outside command blocks; anything else is noise.
      this.onEvent({ kind: "other", name: line.toString("utf8", 0, Math.min(line.length, 32)) });
      return;
    }
    const nameEnd = line.indexOf(0x20);
    const name = line.toString("latin1", 1, nameEnd === -1 ? line.length : nameEnd);

    switch (name) {
      case "output": {
        const parts = splitHeader(line, 2);
        if (parts) this.onEvent({ kind: "output", paneId: parts.header[1], data: decodeOctalEscapes(parts.rest) });
        return;
      }
      case "extended-output": {
        // %extended-output %pane age [future args...] : data
        const sep = line.indexOf(" : ");
        const parts = splitHeader(line, 2);
        if (parts && sep !== -1) {
          this.onEvent({ kind: "output", paneId: parts.header[1], data: decodeOctalEscapes(line.subarray(sep + 3)) });
        }
        return;
      }
      case "begin": {
        const [, time, number, flags] = line.toString("latin1").split(" ");
        this.block = { time, number, fromClient: flags === "1", lines: [], bytes: 0 };
        return;
      }
      default:
        this.onEvent(this.parseNotification(name, line.toString("utf8").split(" ")));
    }
  }

  private handleBlockLine(line: Buffer): void {
    const block = this.block as OpenBlock;
    // A reply line can itself start with "%end", so only the exact matching guard closes the block.
    if (line[0] === 0x25) {
      const text = line.toString("latin1");
      const [tag, time, number] = text.split(" ");
      if ((tag === "%end" || tag === "%error") && time === block.time && number === block.number) {
        this.block = null;
        this.onEvent({ kind: "block", ok: tag === "%end", fromClient: block.fromClient, lines: block.lines });
        return;
      }
    }
    block.bytes += line.length + 1;
    if (block.bytes > this.maxBytes) {
      throw new ControlProtocolError(`control-mode reply exceeds ${this.maxBytes} bytes`);
    }
    block.lines.push(line.toString("utf8"));
  }

  private parseNotification(name: string, words: string[]): ControlEvent {
    switch (name) {
      case "exit":
        return { kind: "exit", reason: words.slice(1).join(" ") };
      case "session-changed":
        return { kind: "session-changed", sessionId: words[1] ?? "", name: words.slice(2).join(" ") };
      case "session-window-changed":
        return { kind: "session-window-changed", sessionId: words[1] ?? "", windowId: words[2] ?? "" };
      case "window-pane-changed":
        return { kind: "window-pane-changed", windowId: words[1] ?? "", paneId: words[2] ?? "" };
      case "layout-change":
        return { kind: "layout-change", windowId: words[1] ?? "" };
      case "pane-mode-changed":
        return { kind: "pane-mode-changed", paneId: words[1] ?? "" };
      case "pause":
        return { kind: "pause", paneId: words[1] ?? "" };
      case "continue":
        return { kind: "continue", paneId: words[1] ?? "" };
      default:
        return { kind: "other", name };
    }
  }
}
