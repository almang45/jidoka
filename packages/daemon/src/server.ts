import http from "node:http";
import net from "node:net";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Duplex } from "node:stream";
import { WebSocketServer, type WebSocket } from "ws";
import type { NotificationToast } from "@jidoka/shared";
import { JidokaHarness } from "./harness.js";
import { attachPtyWebSocket } from "./runtime/ptyBridge.js";
import {
  ValidationError,
  buildAgentEnv,
  engineCommand,
  parseBackend,
  parseEngine,
} from "./runtime/engines.js";
import { discoverSkills } from "./ops/skills.js";
import {
  Authenticator,
  WS_SUBPROTOCOL,
  buildAllowedOrigins,
  isLoopbackHost,
  logAuthRejection,
  loginUrl,
  type AuthFailure,
} from "./auth.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIST_DIR = path.resolve(__dirname, "../../web/dist");

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".webmanifest": "application/manifest+json",
};

// Bodies are small JSON commands; memory files are the largest legitimate payload.
const MAX_BODY_BYTES = 1024 * 1024;
const NOTIFY_LEVELS: ReadonlySet<string> = new Set(["info", "success", "warning", "error"]);

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
  }
}

async function readBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const declared = Number(req.headers["content-length"] ?? 0);
  if (declared > MAX_BODY_BYTES) throw new HttpError(413, "Request body too large");

  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > MAX_BODY_BYTES) {
      req.destroy();
      throw new HttpError(413, "Request body too large");
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new HttpError(400, "Malformed JSON body");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new HttpError(400, "JSON body must be an object");
  }
  return parsed as Record<string, unknown>;
}

function parseNotifyLevel(value: unknown): NotificationToast["level"] {
  if (value === undefined || value === null || value === "") return "info";
  if (typeof value === "string" && NOTIFY_LEVELS.has(value)) {
    return value as NotificationToast["level"];
  }
  throw new ValidationError("level must be one of info, success, warning, error");
}

function sendJson(res: http.ServerResponse, status: number, data: unknown): void {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(status === 204 ? undefined : JSON.stringify(data));
}

function applyCors(res: http.ServerResponse, origin: string): void {
  res.setHeader("Access-Control-Allow-Origin", origin);
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE, OPTIONS");
  res.setHeader("Access-Control-Max-Age", "600");
}

function rejectUpgrade(socket: Duplex, status: 401 | 403 | 404): void {
  const text = { 401: "Unauthorized", 403: "Forbidden", 404: "Not Found" }[status];
  socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

/** Resolve a URL path inside WEB_DIST_DIR, or null when it would escape the bundle directory. */
function resolveStaticPath(pathname: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname === "/" ? "/index.html" : pathname);
  } catch {
    return null;
  }
  if (decoded.includes("\0")) return null;
  const resolved = path.resolve(WEB_DIST_DIR, `.${decoded}`);
  if (resolved !== WEB_DIST_DIR && !resolved.startsWith(`${WEB_DIST_DIR}${path.sep}`)) return null;
  return resolved;
}

export async function startServer(options: {
  host: string;
  port: number;
  dataDir?: string;
}): Promise<{
  harness: JidokaHarness;
  httpServer: http.Server;
  unixServer: net.Server;
  loginUrl: string;
}> {
  const serverUrl = `http://${options.host}:${options.port}`;
  const harness = new JidokaHarness({ dataDir: options.dataDir, serverUrl });
  await harness.init();

  const token = harness.store.getToken();
  if (!token) {
    // Defence in depth: never expose the API without a secret, least of all off-loopback.
    throw new Error("No API token available; refusing to start the HTTP server");
  }
  const auth = new Authenticator(
    token,
    buildAllowedOrigins(options.host, options.port, process.env.JIDOKA_ALLOWED_ORIGINS)
  );
  const login = loginUrl(options.host, options.port, token);

  const reject = (
    res: http.ServerResponse,
    status: 401 | 403,
    reason: AuthFailure,
    req: http.IncomingMessage,
    pathname: string
  ): void => {
    logAuthRejection({
      reason,
      path: pathname,
      origin: req.headers.origin ?? null,
      remote: req.socket.remoteAddress ?? null,
      transport: "http",
    });
    if (status === 401) res.setHeader("WWW-Authenticate", 'Bearer realm="jidoka"');
    sendJson(res, status, {
      error: status === 401 ? "Unauthorized" : "Forbidden",
      reason,
    });
  };

  const httpServer = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", serverUrl);
    const pathname = url.pathname;
    const origin = req.headers.origin;
    const isApi = pathname.startsWith("/api/");

    if (isApi && origin !== undefined) {
      if (!auth.isOriginAllowed(origin)) {
        reject(res, 403, "origin_not_allowed", req, pathname);
        return;
      }
      applyCors(res, origin);
    }
    // Same-origin requests and the SPA both depend on Origin, so caches must key on it.
    res.setHeader("Vary", "Origin");

    if (req.method === "OPTIONS") {
      sendJson(res, isApi ? 204 : 404, {});
      return;
    }

    try {
      // ---- Unauthenticated liveness probe: must not disclose anything about the host ----
      if (pathname === "/api/health" && req.method === "GET") {
        sendJson(res, 200, { ok: true });
        return;
      }

      if (isApi) {
        const failure = auth.checkBearer(req);
        if (failure) {
          reject(res, 401, failure, req, pathname);
          return;
        }
      }

      // ---- REST API ----
      if (pathname === "/api/auth/check" && req.method === "GET") {
        sendJson(res, 200, { ok: true });
        return;
      }

      if (pathname === "/api/snapshot" && req.method === "GET") {
        sendJson(res, 200, await harness.getSnapshot());
        return;
      }

      if (pathname === "/api/workspaces" && req.method === "GET") {
        sendJson(res, 200, harness.store.getState().workspaces);
        return;
      }

      if (pathname === "/api/workspaces" && req.method === "POST") {
        const body = await readBody(req);
        const ws = await harness.createWorkspace({
          name: typeof body.name === "string" ? body.name : undefined,
          engine: parseEngine(body.engine),
          backend: parseBackend(body.backend),
          cwd: typeof body.cwd === "string" ? body.cwd : undefined,
          prompt: typeof body.prompt === "string" ? body.prompt : undefined,
          crewId: typeof body.crewId === "string" ? body.crewId : undefined,
        });
        sendJson(res, 201, ws);
        return;
      }

      const wsMatch = pathname.match(/^\/api\/workspaces\/([^/]+)(?:\/([^/]+))?$/);
      if (wsMatch) {
        const id = decodeURIComponent(wsMatch[1]);
        const action = wsMatch[2];

        if (!action && req.method === "DELETE") {
          await harness.removeWorkspace(id);
          sendJson(res, 200, { ok: true });
          return;
        }
        if (action === "send" && req.method === "POST") {
          const body = await readBody(req);
          const result = await harness.sendMessage(id, String(body.text ?? ""), {
            fromWorkspace:
              typeof body.fromWorkspace === "string" ? body.fromWorkspace : undefined,
            wait: Boolean(body.wait),
          });
          sendJson(res, 200, result);
          return;
        }
        if (action === "read" && req.method === "GET") {
          const screen = url.searchParams.get("screen") === "1";
          const lastN = Number(url.searchParams.get("n") || "10");
          sendJson(res, 200, await harness.readWorkspace(id, { screen, lastN }));
          return;
        }
        if (action === "interrupt" && req.method === "POST") {
          await harness.interruptWorkspace(id);
          sendJson(res, 200, { ok: true });
          return;
        }
        if (action === "mark-read" && req.method === "POST") {
          harness.markRead(id);
          sendJson(res, 200, { ok: true });
          return;
        }
        if (action === "split" && req.method === "POST") {
          const ws = harness.findWorkspace(id);
          if (!ws || ws.backend !== "tmux" || !ws.externalRef) {
            sendJson(res, 400, { error: "Split only supported for tmux workspaces" });
            return;
          }
          const body = await readBody(req);
          await harness.tmux.splitPane(
            ws.externalRef,
            body.direction === "v" ? "v" : "h",
            ws.cwd
          );
          sendJson(res, 200, { ok: true });
          return;
        }
      }

      // ---- Crew & Jobs ----
      if (pathname === "/api/crew" && req.method === "GET") {
        sendJson(res, 200, harness.store.getState().crew);
        return;
      }

      if (pathname === "/api/crew" && req.method === "POST") {
        const body = await readBody(req);
        const member = await harness.hireCrew({
          name: String(body.name || "Crew"),
          role: String(body.role || "Generalist engineer"),
          engine: parseEngine(body.engine),
          defaultCwd: typeof body.defaultCwd === "string" ? body.defaultCwd : undefined,
          avatarColor: typeof body.avatarColor === "string" ? body.avatarColor : undefined,
          personality: (body.personality as Record<string, number>) || undefined,
        });
        sendJson(res, 201, member);
        return;
      }

      const crewMemMatch = pathname.match(/^\/api\/crew\/([^/]+)\/memory$/);
      if (crewMemMatch) {
        const crewId = decodeURIComponent(crewMemMatch[1]);
        const member = harness.store.getState().crew.find((c) => c.id === crewId);
        if (!member) {
          sendJson(res, 404, { error: "Crew member not found" });
          return;
        }
        if (req.method === "GET") {
          const content = await fs.readFile(member.memoryPath, "utf8").catch(() => "");
          sendJson(res, 200, { path: member.memoryPath, content });
          return;
        }
        if (req.method === "POST") {
          const body = await readBody(req);
          await fs.writeFile(member.memoryPath, String(body.content ?? ""), "utf8");
          sendJson(res, 200, { ok: true });
          return;
        }
      }

      if (pathname === "/api/jobs" && req.method === "GET") {
        sendJson(res, 200, harness.store.getState().jobs);
        return;
      }

      if (pathname === "/api/jobs" && req.method === "POST") {
        const body = await readBody(req);
        const job = await harness.addJob({
          title: String(body.title || "Untitled Job"),
          instructions: String(body.instructions || ""),
          crewId: String(body.crewId || harness.store.getState().crew[0]?.id || ""),
          cwd: typeof body.cwd === "string" ? body.cwd : undefined,
          autoStart: body.autoStart !== false,
        });
        sendJson(res, 201, job);
        return;
      }

      const jobMatch = pathname.match(/^\/api\/jobs\/([^/]+)\/(start|review)$/);
      if (jobMatch && req.method === "POST") {
        const jobId = decodeURIComponent(jobMatch[1]);
        const action = jobMatch[2];
        if (action === "start") {
          sendJson(res, 200, await harness.startJob(jobId));
          return;
        }
        if (action === "review") {
          const body = await readBody(req);
          const decision = body.decision === "send_back" ? "send_back" : "approve";
          sendJson(
            res,
            200,
            await harness.reviewJob(
              jobId,
              decision,
              typeof body.feedback === "string" ? body.feedback : undefined
            )
          );
          return;
        }
      }

      // ---- Schedules & Skills ----
      if (pathname === "/api/schedules" && req.method === "GET") {
        sendJson(res, 200, harness.store.getState().schedules);
        return;
      }

      if (pathname === "/api/schedules" && req.method === "POST") {
        const body = await readBody(req);
        const sched = harness.addSchedule({
          name: String(body.name || "Scheduled Prompt"),
          cron: String(body.cron || "0 9 * * 1-5"),
          prompt: String(body.prompt || ""),
          engine: parseEngine(body.engine),
          cwd: typeof body.cwd === "string" ? body.cwd : undefined,
          targetWorkspaceId:
            typeof body.targetWorkspaceId === "string" ? body.targetWorkspaceId : undefined,
          targetCrewId:
            typeof body.targetCrewId === "string" ? body.targetCrewId : undefined,
        });
        sendJson(res, 201, sched);
        return;
      }

      const schedMatch = pathname.match(/^\/api\/schedules\/([^/]+)(?:\/([^/]+))?$/);
      if (schedMatch) {
        const schedId = decodeURIComponent(schedMatch[1]);
        const action = schedMatch[2];
        if (!action && req.method === "DELETE") {
          harness.removeSchedule(schedId);
          sendJson(res, 200, { ok: true });
          return;
        }
        if (action === "toggle" && req.method === "POST") {
          const body = await readBody(req);
          sendJson(res, 200, harness.toggleSchedule(schedId, Boolean(body.enabled)));
          return;
        }
        if (action === "run" && req.method === "POST") {
          await harness.triggerSchedule(schedId);
          sendJson(res, 200, { ok: true });
          return;
        }
      }

      if (pathname === "/api/skills" && req.method === "GET") {
        sendJson(res, 200, await discoverSkills(harness.store.dataDir));
        return;
      }

      // ---- Ops (Herdr mods) ----
      if (pathname === "/api/ops" && req.method === "GET") {
        const force = url.searchParams.get("refresh") === "1";
        sendJson(res, 200, await harness.refreshOps(force));
        return;
      }

      if (pathname === "/api/ops/kube-context" && req.method === "POST") {
        const body = await readBody(req);
        await harness.ops.switchKubeContext(String(body.context || ""));
        sendJson(res, 200, await harness.refreshOps());
        return;
      }

      if (pathname === "/api/ops/gcloud-config" && req.method === "POST") {
        const body = await readBody(req);
        await harness.ops.switchGcloudConfig(String(body.config || ""));
        sendJson(res, 200, await harness.refreshOps());
        return;
      }

      if (pathname === "/api/notify" && req.method === "POST") {
        const body = await readBody(req);
        harness.notify(
          String(body.title || "Notification"),
          String(body.body || body.message || ""),
          parseNotifyLevel(body.level),
          typeof body.workspaceId === "string" ? body.workspaceId : undefined
        );
        sendJson(res, 200, { ok: true });
        return;
      }

      // ---- Static Web App (SPA fallback) ----
      if (req.method === "GET" && !isApi) {
        const candidate = resolveStaticPath(pathname);
        if (!candidate) {
          sendJson(res, 403, { error: "Forbidden" });
          return;
        }
        let filePath = candidate;
        try {
          const stat = await fs.stat(filePath);
          if (stat.isDirectory()) filePath = path.join(filePath, "index.html");
        } catch {
          // Unknown paths are client-side routes: serve the SPA shell.
          filePath = path.join(WEB_DIST_DIR, "index.html");
        }

        try {
          const data = await fs.readFile(filePath);
          const ext = path.extname(filePath);
          res.writeHead(200, {
            "Content-Type": MIME[ext] || "application/octet-stream",
            "X-Content-Type-Options": "nosniff",
            // The login URL carries ?token=; never forward it via Referer.
            "Referrer-Policy": "no-referrer",
            "X-Frame-Options": "DENY",
          });
          res.end(data);
          return;
        } catch {
          res.writeHead(404, { "Content-Type": "text/plain" });
          res.end("Web UI not built yet. Run `pnpm build`.");
          return;
        }
      }

      sendJson(res, 404, { error: "Not found" });
    } catch (err) {
      if (err instanceof HttpError || err instanceof ValidationError) {
        sendJson(res, err instanceof HttpError ? err.status : 400, { error: err.message });
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      process.stderr.write(
        `${JSON.stringify({
          ts: new Date().toISOString(),
          level: "error",
          component: "http",
          event: "request_failed",
          method: req.method,
          path: pathname,
          error: message,
        })}\n`
      );
      if (!res.headersSent) sendJson(res, 500, { error: message });
      else res.end();
    }
  });

  // ---- WebSockets: /ws/events & /ws/terminal/:id ----
  const wss = new WebSocketServer({
    noServer: true,
    // Echo only the protocol name, never the token-bearing entry.
    handleProtocols: (protocols) => (protocols.has(WS_SUBPROTOCOL) ? WS_SUBPROTOCOL : false),
  });
  const eventClients = new Set<WebSocket>();

  harness.subscribe((evt) => {
    const payload = JSON.stringify(evt);
    for (const client of eventClients) {
      if (client.readyState === client.OPEN) {
        client.send(payload);
      }
    }
  });

  httpServer.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url || "/", serverUrl);
    const failure = auth.checkWebSocket(req);
    if (failure) {
      logAuthRejection({
        reason: failure,
        path: url.pathname,
        origin: req.headers.origin ?? null,
        remote: req.socket.remoteAddress ?? null,
        transport: "ws",
      });
      rejectUpgrade(socket, failure === "origin_not_allowed" ? 403 : 401);
      return;
    }

    if (url.pathname === "/ws/events") {
      wss.handleUpgrade(req, socket, head, async (ws) => {
        eventClients.add(ws);
        ws.send(JSON.stringify(await harness.getSnapshot()));
        ws.on("close", () => eventClients.delete(ws));
      });
      return;
    }

    const termMatch = url.pathname.match(/^\/ws\/terminal\/([^/]+)$/);
    if (termMatch) {
      const id = decodeURIComponent(termMatch[1]);
      const wsModel = harness.findWorkspace(id);
      if (!wsModel) {
        rejectUpgrade(socket, 404);
        return;
      }

      wss.handleUpgrade(req, socket, head, async (ws) => {
        const env = buildAgentEnv({
          engine: wsModel.engine,
          workspaceId: wsModel.id,
          socketPath: harness.store.socketPath,
          serverUrl,
        });

        let attachCmd: string[];
        if (wsModel.backend === "tmux" && wsModel.externalRef) {
          const tmuxBin = await harness.tmux.bin();
          attachCmd = [
            tmuxBin,
            "-L",
            harness.tmux.getSocketName(),
            "attach-session",
            "-t",
            wsModel.externalRef,
          ];
        } else if (wsModel.backend === "herdr" && wsModel.externalRef) {
          const hcBin = (await harness.herdr.bin()) || "hc";
          attachCmd = [hcBin, "attach", wsModel.externalRef];
        } else {
          attachCmd = engineCommand(wsModel.engine);
        }

        attachPtyWebSocket(ws, attachCmd, wsModel.cwd, env);
      });
      return;
    }

    rejectUpgrade(socket, 404);
  });

  // ---- Control Socket (Unix socket on macOS/Linux, Named Pipe on Windows) ----
  if (process.platform !== "win32") {
    await fs.unlink(harness.store.socketPath).catch(() => {});
  }
  const unixServer = net.createServer((conn) => {
    let buf = "";
    conn.on("data", async (chunk) => {
      buf += chunk.toString("utf8");
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const req = JSON.parse(line) as {
            cmd: string;
            args?: Record<string, unknown>;
          };
          const result = await handleSocketCommand(harness, req.cmd, req.args ?? {}, login);
          conn.write(`${JSON.stringify({ ok: true, data: result })}\n`);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          conn.write(`${JSON.stringify({ ok: false, error: msg })}\n`);
        }
      }
    });
  });

  await new Promise<void>((resolve, rejectListen) => {
    unixServer.once("error", rejectListen);
    unixServer.listen(harness.store.socketPath, () => {
      unixServer.off("error", rejectListen);
      // The socket is the CLI's trust boundary, so a failed chmod must abort startup.
      const tighten =
        process.platform === "win32"
          ? Promise.resolve()
          : fs.chmod(harness.store.socketPath, 0o600);
      tighten.then(resolve, rejectListen);
    });
  });

  if (!isLoopbackHost(options.host)) {
    process.stderr.write(
      `${JSON.stringify({
        ts: new Date().toISOString(),
        level: "warn",
        component: "http",
        event: "non_loopback_bind",
        host: options.host,
        port: options.port,
        message:
          "API is reachable from the network; every request requires the bearer token. Keep the login URL secret.",
      })}\n`
    );
  }

  await new Promise<void>((resolve, rejectListen) => {
    httpServer.once("error", rejectListen);
    httpServer.listen(options.port, options.host, () => {
      httpServer.off("error", rejectListen);
      resolve();
    });
  });

  return { harness, httpServer, unixServer, loginUrl: login };
}


async function handleSocketCommand(
  harness: JidokaHarness,
  cmd: string,
  args: Record<string, unknown>,
  login: string
): Promise<unknown> {
  switch (cmd) {
    case "list":
      return harness.store.getState().workspaces;
    case "new":
      return harness.createWorkspace({
        name: typeof args.name === "string" ? args.name : undefined,
        engine: parseEngine(args.engine),
        backend: parseBackend(args.backend),
        cwd: typeof args.cwd === "string" ? args.cwd : undefined,
        prompt: typeof args.prompt === "string" ? args.prompt : undefined,
      });
    case "send":
      return harness.sendMessage(String(args.target || ""), String(args.text || ""), {
        fromWorkspace:
          typeof args.fromWorkspace === "string" ? args.fromWorkspace : undefined,
        wait: Boolean(args.wait),
      });
    case "read":
      return harness.readWorkspace(String(args.target || ""), {
        screen: Boolean(args.screen),
        lastN: typeof args.n === "number" ? args.n : 5,
      });
    case "interrupt":
      await harness.interruptWorkspace(String(args.target || ""));
      return { ok: true };
    case "kill":
      await harness.removeWorkspace(String(args.target || ""));
      return { ok: true };
    case "notify":
      harness.notify(
        String(args.title || "Agent Notification"),
        String(args.message || ""),
        parseNotifyLevel(args.level),
        typeof args.fromWorkspace === "string" ? args.fromWorkspace : undefined
      );
      return { ok: true };
    case "crew":
      return {
        crew: harness.store.getState().crew,
        jobs: harness.store.getState().jobs,
      };
    case "job.add":
      return harness.addJob({
        title: String(args.title || "Untitled Job"),
        instructions: String(args.instructions || ""),
        crewId: String(args.crewId || harness.store.getState().crew[0]?.id || ""),
        cwd: typeof args.cwd === "string" ? args.cwd : undefined,
      });
    case "ops":
      return harness.refreshOps();
    case "login-url":
      // The control socket is 0600-gated, so handing the login URL to the local user is safe.
      return { url: login };
    default:
      throw new Error(`Unknown socket command: ${cmd}`);
  }
}
