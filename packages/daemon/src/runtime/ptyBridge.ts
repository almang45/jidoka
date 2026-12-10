import { spawn, type ChildProcess } from "node:child_process";
import type { WebSocket } from "ws";

// Inline Python3 PTY bridge: zero native C++ addon compilation required on Node 26.
// Supports binary stdin/stdout plus JSON resize commands over a simple control prefix.
const PTY_BRIDGE_PY = `
import os, pty, sys, select, struct, fcntl, termios, signal, json

cmd = sys.argv[1:]
pid, master_fd = pty.fork()
if pid == 0:
    os.execvp(cmd[0], cmd)

def set_size(cols, rows):
    try:
        winsize = struct.pack("HHHH", rows, cols, 0, 0)
        fcntl.ioctl(master_fd, termios.TIOCSWINSZ, winsize)
        os.kill(pid, signal.SIGWINCH)
    except Exception:
        pass

set_size(120, 36)
os.set_blocking(master_fd, False)
os.set_blocking(0, False)

buf = b""
ESC_PREFIX = b"\\x1b]9999;"
ESC_SUFFIX = b"\\x07"

try:
    while True:
        rlist, _, _ = select.select([master_fd, 0], [], [], 0.25)
        if master_fd in rlist:
            try:
                data = os.read(master_fd, 16384)
                if not data:
                    break
                os.write(1, data)
            except OSError:
                break
        if 0 in rlist:
            try:
                chunk = os.read(0, 16384)
                if not chunk:
                    break
                buf += chunk
                while ESC_PREFIX in buf:
                    idx = buf.index(ESC_PREFIX)
                    if idx > 0:
                        os.write(master_fd, buf[:idx])
                        buf = buf[idx:]
                    end = buf.find(ESC_SUFFIX, len(ESC_PREFIX))
                    if end == -1:
                        break
                    payload = buf[len(ESC_PREFIX):end].decode("utf-8", "ignore")
                    buf = buf[end + 1:]
                    try:
                        msg = json.loads(payload)
                        if msg.get("type") == "resize":
                            set_size(int(msg["cols"]), int(msg["rows"]))
                    except Exception:
                        pass
                if buf and not buf.startswith(ESC_PREFIX):
                    os.write(master_fd, buf)
                    buf = b""
            except OSError:
                break
        wpid, status = os.waitpid(pid, os.WNOHANG)
        if wpid == pid:
            break
finally:
    try:
        os.close(master_fd)
    except Exception:
        pass
`;

export function attachPtyWebSocket(
  ws: WebSocket,
  command: string[],
  cwd: string,
  env: Record<string, string>
): void {
  const child: ChildProcess = spawn("python3", ["-u", "-c", PTY_BRIDGE_PY, ...command], {
    cwd,
    env: {
      ...env,
      TERM: "xterm-256color",
      COLORTERM: "truecolor",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });

  child.stdout?.on("data", (chunk: Buffer) => {
    if (ws.readyState === ws.OPEN) {
      ws.send(JSON.stringify({ type: "output", data: chunk.toString("utf8") }));
    }
  });

  child.stderr?.on("data", (chunk: Buffer) => {
    if (ws.readyState === ws.OPEN) {
      ws.send(JSON.stringify({ type: "output", data: chunk.toString("utf8") }));
    }
  });

  child.on("exit", (code) => {
    if (ws.readyState === ws.OPEN) {
      ws.send(JSON.stringify({ type: "exit", code: code ?? 0 }));
      ws.close();
    }
  });

  ws.on("message", (raw) => {
    try {
      const msg = JSON.parse(raw.toString("utf8")) as {
        type: string;
        data?: string;
        cols?: number;
        rows?: number;
      };
      if (msg.type === "input" && typeof msg.data === "string") {
        child.stdin?.write(msg.data);
      } else if (msg.type === "resize" && msg.cols && msg.rows) {
        const frame = `\x1b]9999;${JSON.stringify({ type: "resize", cols: msg.cols, rows: msg.rows })}\x07`;
        child.stdin?.write(frame);
      }
    } catch {
      // ignore malformed frames
    }
  });

  ws.on("close", () => {
    if (!child.killed) {
      child.kill("SIGTERM");
    }
  });
}
