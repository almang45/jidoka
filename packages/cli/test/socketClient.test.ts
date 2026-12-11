import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DaemonUnreachableError, request, requestAt } from "../src/socketClient.js";

type Reply = (line: string, socket: net.Socket) => void;

let dir: string;
const servers: net.Server[] = [];

async function serve(name: string, reply: Reply): Promise<{ socketPath: string; seen: string[] }> {
  const socketPath = path.join(dir, name);
  const seen: string[] = [];
  const server = net.createServer((socket) => {
    let buf = "";
    socket.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const idx = buf.indexOf("\n");
      if (idx < 0) return;
      seen.push(buf.slice(0, idx));
      reply(buf.slice(0, idx), socket);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  return { socketPath, seen };
}

/** A socket file nothing listens on, as a SIGKILLed 0.2 daemon leaves behind: the process exits without unlinking. */
function deadSocket(name: string): string {
  const socketPath = path.join(dir, name);
  execFileSync(process.execPath, [
    "-e",
    "require('node:net').createServer().listen(process.argv[1], () => process.exit(0))",
    socketPath,
  ]);
  return socketPath;
}

const ok = (data: unknown): Reply => (_line, socket) => socket.end(`${JSON.stringify({ ok: true, data })}\n`);

beforeEach(async () => {
  // Unix socket paths are capped near 104 bytes, so stay in the short system temp dir.
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "nk-sock-"));
});

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
  await fs.rm(dir, { recursive: true, force: true });
});

describe("requestAt", () => {
  it("sends one JSON line and resolves the daemon's data", async () => {
    const { socketPath, seen } = await serve("d.sock", ok({ id: "ws-1" }));
    await expect(requestAt(socketPath, "list", { all: true })).resolves.toEqual({ id: "ws-1" });
    expect(seen).toEqual([JSON.stringify({ cmd: "list", args: { all: true } })]);
  });

  it("rejects with the daemon's error, bad JSON, an early close or a timeout", async () => {
    const failing = await serve("e.sock", (_l, s) => s.end(`${JSON.stringify({ ok: false, error: "nope" })}\n`));
    await expect(requestAt(failing.socketPath, "x")).rejects.toThrow("nope");
    const bare = await serve("b.sock", (_l, s) => s.end(`${JSON.stringify({ ok: false })}\n`));
    await expect(requestAt(bare.socketPath, "x")).rejects.toThrow("Unknown daemon error");
    const garbled = await serve("g.sock", (_l, s) => s.end("{not json\n"));
    await expect(requestAt(garbled.socketPath, "x")).rejects.toThrow(SyntaxError);
    const silent = await serve("s.sock", (_l, s) => s.end());
    await expect(requestAt(silent.socketPath, "x")).rejects.toThrow("closed the connection without a response (x)");
    const slow = await serve("t.sock", () => undefined);
    await expect(requestAt(slow.socketPath, "x", {}, { timeoutMs: 20 })).rejects.toThrow("Timed out after 0.02s");
  });

  it("does not time out a waiting request", async () => {
    const late = await serve("w.sock", (_l, s) => setTimeout(() => s.end(`${JSON.stringify({ ok: true, data: 1 })}\n`), 40));
    await expect(requestAt(late.socketPath, "send", {}, { wait: true, timeoutMs: 10 })).resolves.toBe(1);
  });

  it("reports an unreachable daemon with the errno code", async () => {
    const missing = path.join(dir, "missing.sock");
    const err = await requestAt(missing, "list").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DaemonUnreachableError);
    expect(err).toMatchObject({ socketPath: missing, code: "ENOENT" });
    expect((err as Error).message).toContain("Is the daemon running?");
  });
});

describe("request", () => {
  it("falls through a dead inherited socket to the default", async () => {
    const stale = deadSocket("jidoka.sock");
    await expect(fs.stat(stale)).resolves.toBeTruthy();
    const live = await serve("nakhoda.sock", ok("pong"));
    await expect(request([stale, live.socketPath], "ping")).resolves.toBe("pong");
    await expect(request([path.join(dir, "gone.sock"), live.socketPath], "ping")).resolves.toBe("pong");
    expect(live.seen).toHaveLength(2);
  });

  it("never resends a request the first daemon received", async () => {
    const first = await serve("a.sock", (_l, s) => s.end(`${JSON.stringify({ ok: false, error: "busy" })}\n`));
    const second = await serve("b.sock", ok("dup"));
    await expect(request([first.socketPath, second.socketPath], "new")).rejects.toThrow("busy");
    expect(second.seen).toEqual([]);
  });

  it("reports the last socket when none answers, and needs at least one", async () => {
    const last = path.join(dir, "last.sock");
    await expect(request([path.join(dir, "first.sock"), last], "list")).rejects.toMatchObject({ socketPath: last });
    await expect(request([], "list")).rejects.toThrow("No Nakhoda daemon socket");
  });
});
