import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import type { WebSocket } from "ws";
import { errorCode, errorMessage, logEvent } from "../log.js";
import { ControlProtocolParser, type ControlEvent } from "./controlProtocol.js";

/**
 * Streams one tmux session to one WebSocket through a control-mode client (`tmux -C attach`).
 * Plain pipes, no PTY: tmux owns the terminal, we only relay %output and inject input with send-keys -H.
 * Only the session's active pane is rendered; splits are followed via %window-pane-changed.
 */

export interface TerminalBridgeHandle {
  /** Detach the control client (the tmux session keeps running) and close the socket; idempotent. */
  dispose(): void;
}

export interface TmuxControlOptions {
  tmuxBin: string;
  socketName: string;
  sessionName: string;
  env: NodeJS.ProcessEnv;
}

type TerminalFrame =
  | { type: "output"; data: string }
  | { type: "exit"; code: number; signal?: string; reason?: string }
  | { type: "error"; message: string };

interface CommandReply {
  ok: boolean;
  lines: string[];
}

type ReplyHandler = (reply: CommandReply) => void;

// Matches xterm.js's default scrollback, so a reload restores what the user could scroll to before.
const HISTORY_LINES = 1000;
// tmux pauses a pane (and drops its output) once we are this many seconds behind, bounding its buffer.
const PAUSE_AFTER_SECONDS = 2;
const MAX_PROTOCOL_BYTES = 8 * 1024 * 1024;
// Above this much unsent WS data we stop reading tmux; pause-after then caps what tmux holds for us.
const WS_HIGH_WATER_BYTES = 4 * 1024 * 1024;
const WS_LOW_WATER_BYTES = 512 * 1024;
const BACKPRESSURE_POLL_MS = 50;
// One send-keys line carries this many bytes as hex (~3 KiB of command text), well under tmux limits.
const SEND_KEYS_CHUNK_BYTES = 1024;
const MAX_STDIN_BACKLOG_BYTES = 4 * 1024 * 1024;
const MAX_EARLY_INPUT_BYTES = 1024 * 1024;
// The browser sends its size right after connecting; wait briefly so the first snapshot is drawn at that size.
const INITIAL_SIZE_WAIT_MS = 300;
const DETACH_GRACE_MS = 1000;
const MAX_STDERR_CHARS = 4096;
const MAX_DIMENSION = 1000;

const PANE_STATE_FORMAT = [
  "#{cursor_x}",
  "#{cursor_y}",
  "#{alternate_on}",
  "#{cursor_flag}",
  "#{keypad_cursor_flag}",
  "#{keypad_flag}",
  "#{bracket_paste_flag}",
  "#{mouse_standard_flag}",
  "#{mouse_button_flag}",
  "#{mouse_any_flag}",
  "#{mouse_sgr_flag}",
  "#{insert_flag}",
  "#{wrap_flag}",
  "#{scroll_region_upper}",
  "#{scroll_region_lower}",
  "#{pane_height}",
].join(" ");

const PANE_ID = /^%\d+$/;
const WINDOW_ID = /^@\d+$/;

function quoteFormat(format: string): string {
  // Control-mode lines go through tmux's command parser; single quotes keep #{...} and spaces literal.
  return `'${format.replace(/'/g, "")}'`;
}

/** Rebuilds the terminal modes that capture-pane does not carry, so TUIs keep working after a reload. */
function restoreModes(state: string[]): string {
  // Index 2 (alternate_on) is applied before the screen is drawn, so it is skipped here.
  const [cx, cy, , cursor, keypadCursor, keypad, bracket, mStd, mBtn, mAny, mSgr, insert, wrap, top, bottom, height] =
    state.map((v) => Number(v) || 0);
  let out = "\x1b[0m";
  if (height > 0 && (top !== 0 || bottom !== height - 1)) out += `\x1b[${top + 1};${bottom + 1}r`;
  out += `\x1b[${cy + 1};${cx + 1}H`;
  if (!cursor) out += "\x1b[?25l";
  if (keypadCursor) out += "\x1b[?1h";
  if (keypad) out += "\x1b=";
  if (bracket) out += "\x1b[?2004h";
  if (mStd) out += "\x1b[?1000h";
  if (mBtn) out += "\x1b[?1002h";
  if (mAny) out += "\x1b[?1003h";
  if (mSgr) out += "\x1b[?1006h";
  if (insert) out += "\x1b[4h";
  if (!wrap) out += "\x1b[?7l";
  return out;
}

function toHexArgs(bytes: Buffer): string {
  let out = "";
  for (const b of bytes) out += ` ${b.toString(16).padStart(2, "0")}`;
  return out;
}

export function attachTmuxControl(ws: WebSocket, options: TmuxControlOptions): TerminalBridgeHandle {
  const { sessionName } = options;
  const log = (level: "debug" | "info" | "warn" | "error", event: string, fields: Record<string, unknown> = {}): void =>
    logEvent(level, "terminal", event, { session: sessionName, ...fields });

  let finished = false;
  let detaching = false;
  let child: ChildProcessWithoutNullStreams;

  const sendFrame = (frame: TerminalFrame): void => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(frame));
  };

  const closeWs = (code: number, reason: string): void => {
    if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING) ws.close(code, reason);
  };

  const finish = (frame: TerminalFrame): void => {
    if (finished) return;
    finished = true;
    sendFrame(frame);
    closeWs(frame.type === "error" ? 1011 : 1000, frame.type);
  };

  try {
    // -u: tmux would otherwise guess UTF-8 support from the daemon's locale and may mangle capture-pane output.
    child = spawn(
      options.tmuxBin,
      ["-u", "-L", options.socketName, "-C", "attach-session", "-t", `=${sessionName}`],
      { env: options.env, stdio: ["pipe", "pipe", "pipe"] }
    );
  } catch (err) {
    log("error", "control_spawn_failed", { error: errorMessage(err) });
    finish({ type: "error", message: `Cannot start tmux control client: ${errorMessage(err)}` });
    return { dispose: () => undefined };
  }

  const isAlive = (): boolean => child.exitCode === null && child.signalCode === null;

  // ---- command channel: each command yields one %begin/%end|%error block, in the order sent ----
  // Handlers run synchronously while the stream is parsed, so they see output exactly where tmux placed it.
  const inflight: ReplyHandler[] = [];
  const sendCommands = (commands: string[], handlers: ReplyHandler[]): void => {
    const refuse = (reason: string): void => {
      for (const handler of handlers) handler({ ok: false, lines: [reason] });
    };
    if (finished || !isAlive() || !child.stdin.writable) {
      refuse("control client is not running");
      return;
    }
    if (child.stdin.writableLength > MAX_STDIN_BACKLOG_BYTES) {
      refuse("tmux is not reading input fast enough");
      return;
    }
    inflight.push(...handlers);
    // One line runs as one command list, which tmux executes without reading pane output in between.
    child.stdin.write(`${commands.join(" ; ")}\n`);
  };
  const command = (line: string): Promise<CommandReply> =>
    new Promise((resolve) => sendCommands([line], [resolve]));

  const commandOrLog = (line: string): void => {
    command(line).then(
      (reply) => {
        if (!reply.ok && !finished) {
          log("warn", "command_failed", { command: line.split(" ", 1)[0], reply: reply.lines.join(" ").slice(0, 200) });
        }
      },
      (err: unknown) => log("error", "command_rejected", { error: errorMessage(err) })
    );
  };

  // ---- pane tracking and screen sync ----
  let sessionId = "";
  let windowId = "";
  let activePane = "";
  let decoder = new StringDecoder("utf8");
  // Output for the active pane is dropped while a snapshot is in flight; the snapshot already contains it.
  let syncing = true;
  let syncGeneration = 0;
  const pausedPanes = new Set<string>();
  let earlyInput: Buffer[] = [];
  let earlyInputBytes = 0;

  /**
   * Snapshot the active pane, then go live. capture-pane and display-message run as one command list,
   * so %output before their replies is already in the capture and %output after them is not.
   */
  const sync = (): void => {
    if (!PANE_ID.test(activePane)) return;
    const generation = ++syncGeneration;
    const pane = activePane;
    syncing = true;
    if (pausedPanes.delete(pane)) commandOrLog(`refresh-client -A '${pane}:continue'`);
    let capture: CommandReply = { ok: false, lines: [] };
    sendCommands(
      [
        `capture-pane -p -e -J -S -${HISTORY_LINES} -t ${pane}`,
        `display-message -p -t ${pane} ${quoteFormat(PANE_STATE_FORMAT)}`,
      ],
      [
        (reply) => {
          capture = reply;
        },
        (state) => {
          if (generation !== syncGeneration || finished) return;
          syncing = false;
          decoder = new StringDecoder("utf8");
          if (!capture.ok || !state.ok) {
            log("warn", "snapshot_failed", { pane, reply: [...capture.lines, ...state.lines].join(" ").slice(0, 200) });
            return;
          }
          const fields = (state.lines[0] ?? "").split(" ");
          // RIS first: a pane switch must not inherit the previous pane's modes or screen.
          let frame = "\x1bc";
          if (fields[2] === "1") frame += "\x1b[?1049h";
          frame += capture.lines.join("\r\n");
          frame += restoreModes(fields);
          sendFrame({ type: "output", data: frame });
        },
      ]
    );
  };

  const refreshActivePane = async (): Promise<void> => {
    const reply = await command(`display-message -p ${quoteFormat("#{pane_id} #{window_id}")}`);
    const [pane, win] = (reply.lines[0] ?? "").split(" ");
    if (!reply.ok || !PANE_ID.test(pane ?? "") || !WINDOW_ID.test(win ?? "")) {
      log("warn", "active_pane_unknown", { reply: reply.lines.join(" ").slice(0, 200) });
      return;
    }
    activePane = pane;
    windowId = win;
    // Snapshot before replaying early keystrokes, so their echo streams live after the restored screen.
    sync();
    flushEarlyInput();
  };

  const refreshActivePaneOrLog = (): void => {
    refreshActivePane().catch((err: unknown) => log("error", "pane_refresh_failed", { error: errorMessage(err) }));
  };

  // ---- input ----
  const sendInput = (bytes: Buffer): void => {
    if (!PANE_ID.test(activePane)) {
      if (earlyInputBytes + bytes.length > MAX_EARLY_INPUT_BYTES) {
        log("warn", "early_input_dropped", { bytes: bytes.length });
        return;
      }
      earlyInput.push(bytes);
      earlyInputBytes += bytes.length;
      return;
    }
    for (let off = 0; off < bytes.length; off += SEND_KEYS_CHUNK_BYTES) {
      // -H writes each byte to the pane verbatim: escape sequences, UTF-8 and bracketed pastes survive intact.
      commandOrLog(`send-keys -t ${activePane} -H${toHexArgs(bytes.subarray(off, off + SEND_KEYS_CHUNK_BYTES))}`);
    }
  };

  function flushEarlyInput(): void {
    const queued = earlyInput;
    earlyInput = [];
    earlyInputBytes = 0;
    for (const chunk of queued) sendInput(chunk);
  }

  // ---- size ----
  let initialSizeTimer: NodeJS.Timeout | null = null;
  let started = false;
  const start = (): void => {
    if (started) return;
    started = true;
    if (initialSizeTimer) clearTimeout(initialSizeTimer);
    refreshActivePaneOrLog();
  };

  const resize = (cols: number, rows: number): void => {
    commandOrLog(`refresh-client -C ${cols}x${rows}`);
    start();
  };

  // ---- protocol events ----
  const handleEvent = (event: ControlEvent): void => {
    switch (event.kind) {
      case "output":
        if (event.paneId === activePane && !syncing) {
          const text = decoder.write(event.data);
          if (text) sendFrame({ type: "output", data: text });
        }
        return;
      case "block": {
        // Blocks not flagged as ours (e.g. the attach-session itself) have no waiter.
        if (!event.fromClient) return;
        const handler = inflight.shift();
        if (handler) handler({ ok: event.ok, lines: event.lines });
        else log("warn", "unexpected_reply", { ok: event.ok });
        return;
      }
      case "exit":
        log(detaching ? "debug" : "info", "control_exit", { reason: event.reason });
        if (!detaching) finish({ type: "exit", code: 0, reason: event.reason || "session ended" });
        return;
      case "session-changed":
        if (sessionId && event.sessionId !== sessionId) {
          // detach-on-destroy off moved us to another session: ours is gone, never stream a stranger's.
          log("info", "session_switched_away", { to: event.name });
          finish({ type: "exit", code: 0, reason: "session ended" });
          return;
        }
        sessionId = event.sessionId;
        return;
      case "session-window-changed":
        if (event.sessionId === sessionId && event.windowId !== windowId) refreshActivePaneOrLog();
        return;
      case "window-pane-changed":
        if (event.windowId === windowId && event.paneId !== activePane) {
          activePane = event.paneId;
          sync();
        }
        return;
      case "pane-mode-changed":
        if (event.paneId === activePane) sync();
        return;
      case "pause":
        pausedPanes.add(event.paneId);
        if (event.paneId === activePane) {
          log("info", "pane_paused", { pane: event.paneId });
          sync();
        }
        return;
      case "continue":
        pausedPanes.delete(event.paneId);
        return;
      case "layout-change":
      case "other":
        return;
    }
  };

  const parser = new ControlProtocolParser(handleEvent, MAX_PROTOCOL_BYTES);

  // ---- backpressure: a slow browser stops our reads; tmux then pauses the pane instead of buffering ----
  let backpressureTimer: NodeJS.Timeout | null = null;
  const checkBackpressure = (): void => {
    if (ws.bufferedAmount > WS_HIGH_WATER_BYTES && !backpressureTimer) {
      child.stdout.pause();
      log("debug", "backpressure_on", { buffered: ws.bufferedAmount });
      backpressureTimer = setInterval(() => {
        if (finished || ws.bufferedAmount < WS_LOW_WATER_BYTES) {
          if (backpressureTimer) clearInterval(backpressureTimer);
          backpressureTimer = null;
          if (!finished) child.stdout.resume();
        }
      }, BACKPRESSURE_POLL_MS);
    }
  };

  child.stdout.on("data", (chunk: Buffer) => {
    try {
      parser.feed(chunk);
    } catch (err) {
      log("error", "protocol_error", { error: errorMessage(err) });
      finish({ type: "error", message: `tmux control protocol error: ${errorMessage(err)}` });
      teardown();
      return;
    }
    checkBackpressure();
  });

  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (text: string) => {
    if (stderr.length < MAX_STDERR_CHARS) stderr += text.slice(0, MAX_STDERR_CHARS - stderr.length);
  });

  // EPIPE here only means tmux exited between our liveness check and the write; "close" reports it.
  child.stdin.on("error", (err) => {
    log("debug", "stdin_error", { error: err.message, code: errorCode(err) });
  });

  child.on("error", (err) => {
    log("error", "control_client_error", { error: err.message, code: errorCode(err) });
    finish({ type: "error", message: `tmux control client failed: ${err.message}` });
  });

  child.on("close", (code, signal) => {
    for (const handler of inflight.splice(0)) handler({ ok: false, lines: ["control client exited"] });
    if (backpressureTimer) clearInterval(backpressureTimer);
    if (initialSizeTimer) clearTimeout(initialSizeTimer);
    if (detaching) return;
    const detail = stderr.trim();
    if (code !== 0 || detail) {
      log("warn", "control_client_exited", { code, signal, stderr: detail.slice(0, 500) });
      finish({ type: "error", message: detail || `tmux control client exited with code ${code ?? signal}` });
    } else {
      finish({ type: "exit", code: 0, reason: "session ended" });
    }
  });

  // Flow control must be on before any output; set it first so it precedes everything else we send.
  commandOrLog(`refresh-client -f pause-after=${PAUSE_AFTER_SECONDS}`);
  initialSizeTimer = setTimeout(start, INITIAL_SIZE_WAIT_MS);

  ws.on("message", (raw) => {
    let msg: { type?: unknown; data?: unknown; cols?: unknown; rows?: unknown };
    try {
      msg = JSON.parse(raw.toString()) as typeof msg;
    } catch (err) {
      log("debug", "malformed_frame", { error: errorMessage(err) });
      return;
    }
    if (msg.type === "input" && typeof msg.data === "string") {
      if (msg.data) sendInput(Buffer.from(msg.data, "utf8"));
    } else if (
      msg.type === "resize" &&
      Number.isInteger(msg.cols) &&
      Number.isInteger(msg.rows) &&
      (msg.cols as number) > 0 &&
      (msg.rows as number) > 0
    ) {
      resize(Math.min(msg.cols as number, MAX_DIMENSION), Math.min(msg.rows as number, MAX_DIMENSION));
    }
  });

  ws.on("error", (err) => {
    log("warn", "ws_error", { error: err.message });
  });

  /** Detach only: EOF on stdin makes the control client leave; the session itself is never touched. */
  function teardown(): void {
    if (detaching) return;
    detaching = true;
    if (backpressureTimer) clearInterval(backpressureTimer);
    if (initialSizeTimer) clearTimeout(initialSizeTimer);
    if (!isAlive()) return;
    child.stdin.end();
    const killTimer = setTimeout(() => {
      if (isAlive()) child.kill("SIGTERM");
    }, DETACH_GRACE_MS);
    killTimer.unref();
  }

  ws.on("close", () => {
    finished = true;
    teardown();
  });

  return {
    dispose: () => {
      finished = true;
      teardown();
      closeWs(1001, "shutting down");
    },
  };
}
