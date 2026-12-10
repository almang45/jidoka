import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import { StringDecoder } from "node:string_decoder";
import type { WebSocket } from "ws";
import { errorCode, errorMessage, logEvent } from "../log.js";

// Inline Python3 PTY bridge: zero native C++ addon compilation required on Node 26.
// Supports binary stdin/stdout plus JSON resize commands over a simple control prefix.
// master_fd is non-blocking, so input is queued in `pending` and flushed only when select()
// reports the PTY writable; short writes and EAGAIN keep the remainder instead of dropping it.
const PTY_BRIDGE_PY = `
import os, pty, sys, select, struct, fcntl, termios, signal, json, errno

cmd = sys.argv[1:]
pid, master_fd = pty.fork()
if pid == 0:
    try:
        os.execvp(cmd[0], cmd)
    except OSError as e:
        sys.stderr.write("jidoka: cannot exec %s: %s\\r\\n" % (cmd[0], e.strerror))
        os._exit(127)

def set_size(cols, rows):
    try:
        winsize = struct.pack("HHHH", rows, cols, 0, 0)
        fcntl.ioctl(master_fd, termios.TIOCSWINSZ, winsize)
        os.kill(pid, signal.SIGWINCH)
    except Exception:
        pass

def write_all(fd, data):
    view = memoryview(data)
    while view:
        n = os.write(fd, view)
        view = view[n:]

set_size(120, 36)
os.set_blocking(master_fd, False)
os.set_blocking(0, False)

ESC_PREFIX = b"\\x1b]9999;"
ESC_SUFFIX = b"\\x07"
MAX_FRAME = 4096
MAX_PENDING = 1 << 20
RETRYABLE = (errno.EAGAIN, errno.EWOULDBLOCK, errno.EINTR)

buf = b""
pending = b""
stdin_open = True
exit_status = None

def parse_stdin(flush_tail):
    global buf, pending
    while True:
        idx = buf.find(ESC_PREFIX)
        if idx == -1:
            keep = 0
            if not flush_tail:
                # Hold back a split control prefix; a lone ESC (the Esc key) is never held.
                for k in range(min(len(ESC_PREFIX) - 1, len(buf)), 1, -1):
                    if ESC_PREFIX.startswith(buf[-k:]):
                        keep = k
                        break
            pending += buf[:len(buf) - keep]
            buf = buf[len(buf) - keep:]
            return
        pending += buf[:idx]
        buf = buf[idx:]
        end = buf.find(ESC_SUFFIX, len(ESC_PREFIX))
        if end == -1:
            if flush_tail or len(buf) > MAX_FRAME:
                pending += buf
                buf = b""
            return
        payload = buf[len(ESC_PREFIX):end].decode("utf-8", "ignore")
        buf = buf[end + 1:]
        try:
            msg = json.loads(payload)
            if msg.get("type") == "resize":
                set_size(int(msg["cols"]), int(msg["rows"]))
        except Exception:
            pass

def drain_master():
    while True:
        try:
            data = os.read(master_fd, 65536)
        except OSError:
            return
        if not data:
            return
        write_all(1, data)

try:
    while True:
        rset = [master_fd]
        if stdin_open and len(pending) < MAX_PENDING:
            rset.append(0)
        wset = [master_fd] if pending else []
        rlist, wlist, _ = select.select(rset, wset, [], 0.25)

        if master_fd in rlist:
            try:
                data = os.read(master_fd, 65536)
            except OSError as e:
                if e.errno not in RETRYABLE:
                    break
                data = None
            if data == b"":
                break
            if data:
                write_all(1, data)

        if master_fd in wlist and pending:
            try:
                n = os.write(master_fd, pending)
                pending = pending[n:]
            except OSError as e:
                if e.errno not in RETRYABLE:
                    break

        if 0 in rlist:
            try:
                chunk = os.read(0, 65536)
            except OSError as e:
                if e.errno not in RETRYABLE:
                    break
                chunk = None
            if chunk == b"":
                stdin_open = False
                break
            if chunk:
                buf += chunk
                parse_stdin(False)
        elif buf and not rlist and not wlist:
            # Input went quiet: a held-back partial prefix was really user input.
            parse_stdin(True)

        wpid, status = os.waitpid(pid, os.WNOHANG)
        if wpid == pid:
            exit_status = status
            drain_master()
            break
finally:
    try:
        os.close(master_fd)
    except Exception:
        pass

if exit_status is None:
    try:
        wpid, status = os.waitpid(pid, os.WNOHANG)
        if wpid == pid:
            exit_status = status
    except ChildProcessError:
        pass

if exit_status is not None:
    try:
        sys.exit(os.waitstatus_to_exitcode(exit_status))
    except (AttributeError, ValueError):
        sys.exit(0)
`;

export interface PtyBridgeHandle {
  /** Kill the PTY process and close the socket; safe to call more than once. */
  dispose(): void;
}

type BridgeFrame =
  | { type: "output"; data: string }
  | { type: "exit"; code: number; signal?: string }
  | { type: "error"; message: string };

function resolveCwd(cwd: string): { cwd: string; fallback: boolean } {
  try {
    if (fs.statSync(cwd).isDirectory()) return { cwd, fallback: false };
  } catch (err) {
    if (errorCode(err) !== "ENOENT" && errorCode(err) !== "ENOTDIR") {
      logEvent("warn", "pty", "cwd_stat_failed", { cwd, error: errorMessage(err) });
    }
  }
  return { cwd: os.homedir(), fallback: true };
}

export function attachPtyWebSocket(
  ws: WebSocket,
  command: string[],
  cwd: string,
  env: Record<string, string>
): PtyBridgeHandle {
  let finished = false;

  const sendFrame = (frame: BridgeFrame): void => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(frame));
  };

  const finish = (frame: BridgeFrame): void => {
    if (finished) return;
    finished = true;
    sendFrame(frame);
    if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING) ws.close();
  };

  const resolved = resolveCwd(cwd);
  if (resolved.fallback) {
    logEvent("warn", "pty", "cwd_missing", { cwd, fallback: resolved.cwd });
    sendFrame({
      type: "output",
      data: `\x1b[33m[jidoka] working directory ${cwd} no longer exists; starting in ${resolved.cwd}]\x1b[0m\r\n`,
    });
  }

  let child: ChildProcess;
  try {
    child = spawn("python3", ["-u", "-c", PTY_BRIDGE_PY, ...command], {
      cwd: resolved.cwd,
      env: {
        ...env,
        TERM: "xterm-256color",
        COLORTERM: "truecolor",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch (err) {
    logEvent("error", "pty", "spawn_failed", { error: errorMessage(err) });
    finish({ type: "error", message: `Cannot start terminal: ${errorMessage(err)}` });
    return { dispose: () => undefined };
  }

  const isAlive = (): boolean => !finished && child.exitCode === null && child.signalCode === null;

  // One decoder per stream so a multibyte character split across chunks is not mangled.
  const stdoutDecoder = new StringDecoder("utf8");
  const stderrDecoder = new StringDecoder("utf8");
  const forward = (decoder: StringDecoder) => (chunk: Buffer) => {
    const data = decoder.write(chunk);
    if (data) sendFrame({ type: "output", data });
  };
  child.stdout?.on("data", forward(stdoutDecoder));
  child.stderr?.on("data", forward(stderrDecoder));

  child.on("error", (err) => {
    logEvent("error", "pty", "bridge_error", { error: err.message, code: errorCode(err) });
    const hint = errorCode(err) === "ENOENT" ? " (is python3 installed and on PATH?)" : "";
    finish({ type: "error", message: `Terminal bridge failed: ${err.message}${hint}` });
  });

  // EPIPE here just means the bridge exited between our liveness check and the write.
  child.stdin?.on("error", (err) => {
    logEvent("debug", "pty", "stdin_error", { error: err.message, code: errorCode(err) });
  });

  child.on("close", (code, signal) => {
    const tail = stdoutDecoder.end() + stderrDecoder.end();
    if (tail) sendFrame({ type: "output", data: tail });
    finish({ type: "exit", code: code ?? 0, ...(signal ? { signal } : {}) });
  });

  const writeInput = (data: string): void => {
    const stdin = child.stdin;
    if (!isAlive() || !stdin || stdin.destroyed || !stdin.writable) return;
    stdin.write(data);
  };

  ws.on("message", (raw) => {
    let msg: { type?: unknown; data?: unknown; cols?: unknown; rows?: unknown };
    try {
      msg = JSON.parse(raw.toString()) as typeof msg;
    } catch {
      logEvent("debug", "pty", "malformed_frame");
      return;
    }
    if (msg.type === "input" && typeof msg.data === "string") {
      writeInput(msg.data);
    } else if (
      msg.type === "resize" &&
      Number.isInteger(msg.cols) &&
      Number.isInteger(msg.rows) &&
      (msg.cols as number) > 0 &&
      (msg.rows as number) > 0
    ) {
      writeInput(`\x1b]9999;${JSON.stringify({ type: "resize", cols: msg.cols, rows: msg.rows })}\x07`);
    }
  });

  ws.on("error", (err) => {
    logEvent("warn", "pty", "ws_error", { error: err.message });
  });

  const dispose = (): void => {
    if (isAlive()) child.kill("SIGTERM");
    finished = true;
    if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING) ws.close(1001, "shutting down");
  };

  ws.on("close", () => {
    if (isAlive()) child.kill("SIGTERM");
  });

  return { dispose };
}
