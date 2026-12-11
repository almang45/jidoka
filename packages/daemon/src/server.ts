import http from "node:http";
import net from "node:net";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Duplex } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { WebSocketServer, type RawData, type WebSocket } from "ws";
import type { NotificationToast } from "@nakhoda/shared";
import { NakhodaHarness } from "./harness.js";
import { attachTmuxControl, type TerminalBridgeHandle } from "./runtime/tmuxControl.js";
import { TmuxUnsupportedError, tmuxClientEnv } from "./runtime/tmux.js";
import { ChatBusyError } from "./runtime/chatRunner.js";
import { errorCode, errorMessage, logEvent } from "./log.js";
import { ValidationError, parseBackend, parseEngine } from "./runtime/engines.js";
import { discoverSkills } from "./ops/skills.js";
import { SkillNotFoundError, SkillshareCommandError, SkillshareUnavailableError } from "./ops/skillManager.js";
import { WaitAbortedError, parseWaitMode, parseWaitTimeout } from "./hierarchy.js";
import { CheckpointError, normalizeLabel, parseCheckpointId } from "./git/checkpoints.js";
import { configureGitSshAuthSock } from "./git/sshAuthSock.js";
import { TemplateNotFoundError } from "./templates.js";
import {
  NotFoundError,
  handleKnowledgeRoute,
  handleKnowledgeSocketCommand,
  isHandled,
  optionalEngine,
  optionalTemplateSlug,
} from "./knowledgeRoutes.js";
import { parseDeliverList, parseNotifyOn } from "./delivery/index.js";
import { DeliveryError } from "./delivery/transport.js";
import { ScheduleBusyError } from "./scheduleRuns.js";
import { HerdrUnavailableError } from "./herdr.js";
import { handleSpaceRoute, handleSpaceSocketCommand, isSpaceCommandHandled, optionalSpaceRef } from "./spaceRoutes.js";
import { parseSchedulePatch } from "./scheduleEdit.js";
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
// A control-socket request is one JSON line; anything larger is a misbehaving or hostile client.
const MAX_CONTROL_LINE_CHARS = 1024 * 1024;
const SOCKET_PROBE_TIMEOUT_MS = 1000;
// Resize plus a few keystrokes typed while the tmux session is being prepared.
const MAX_EARLY_TERMINAL_FRAMES = 64;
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

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

const MAX_PATH_LENGTH = 4096;

/** A repo-relative path, kept verbatim: file names may start or end with spaces. */
function parseDiffPath(value: unknown): string {
  if (typeof value !== "string" || value === "" || value.length > MAX_PATH_LENGTH || value.includes("\0")) {
    throw new ValidationError("path must be a non-empty repository-relative path");
  }
  return value;
}

function parseOptionalBool(value: unknown, field: string): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === "boolean") return value;
  throw new ValidationError(`${field} must be a boolean`);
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
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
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

/** True when another process is accepting connections on the control socket. */
function isControlSocketLive(socketPath: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const probe = net.createConnection(socketPath);
    // A hung connect means something owns the path; err on the side of not stealing it.
    const timer = setTimeout(() => {
      probe.destroy();
      resolve(true);
    }, SOCKET_PROBE_TIMEOUT_MS);
    probe.once("connect", () => {
      clearTimeout(timer);
      probe.end();
      resolve(true);
    });
    probe.once("error", (err) => {
      clearTimeout(timer);
      const code = errorCode(err);
      if (code === "ENOENT" || code === "ECONNREFUSED") resolve(false);
      else reject(new Error(`Cannot probe control socket ${socketPath}: ${err.message}`));
    });
  });
}

function listenOn(server: net.Server, ...args: unknown[]): Promise<void> {
  return new Promise<void>((resolve, rejectListen) => {
    const onError = (err: Error) => rejectListen(err);
    server.once("error", onError);
    (server.listen as (...a: unknown[]) => net.Server)(...args, () => {
      server.off("error", onError);
      resolve();
    });
  });
}

export async function startServer(options: {
  host: string;
  port: number;
  dataDir?: string;
}): Promise<{
  harness: NakhodaHarness;
  httpServer: http.Server;
  unixServer: net.Server;
  loginUrl: string;
  close: () => Promise<void>;
}> {
  const serverUrl = `http://${options.host}:${options.port}`;
  const harness = new NakhodaHarness({ dataDir: options.dataDir, serverUrl });
  const socketPath = harness.store.socketPath;
  // Probe before init so a second instance never touches the live daemon's state or socket.
  if (await isControlSocketLive(socketPath)) {
    throw new Error(`Nakhoda daemon already running (control socket ${socketPath} is accepting connections)`);
  }
  // A live 0.2 daemon keeps writing state.json through the old path, undoing the migration init is about to do.
  const legacySocketPath = harness.store.legacySocketPath;
  if (await isControlSocketLive(legacySocketPath)) {
    throw new Error(`Jidoka 0.2 is still running (control socket ${legacySocketPath}); quit it, then start Nakhoda`);
  }
  // Before init: restored workspaces may run git (worktree checks) right away.
  await configureGitSshAuthSock();
  await harness.init();

  const token = harness.store.getToken();
  if (!token) {
    // Defence in depth: never expose the API without a secret, least of all off-loopback.
    throw new Error("No API token available; refusing to start the HTTP server");
  }
  const auth = new Authenticator(
    token,
    buildAllowedOrigins(options.host, options.port, process.env.NAKHODA_ALLOWED_ORIGINS)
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
    if (status === 401) res.setHeader("WWW-Authenticate", 'Bearer realm="nakhoda"');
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
          engine: optionalEngine(body.engine),
          backend: parseBackend(body.backend),
          cwd: typeof body.cwd === "string" ? body.cwd : undefined,
          prompt: typeof body.prompt === "string" ? body.prompt : undefined,
          crewId: typeof body.crewId === "string" ? body.crewId : undefined,
          parent: optionalString(body.parent),
          worktree: parseOptionalBool(body.worktree, "worktree"),
          templateSlug: optionalTemplateSlug(body.templateSlug),
          space: optionalSpaceRef(body.space),
        });
        sendJson(res, 201, ws);
        return;
      }

      const approvalMatch = pathname.match(/^\/api\/workspaces\/([^/]+)\/approvals\/([^/]+)$/);
      if (approvalMatch && req.method === "POST") {
        const body = await readBody(req);
        const ws = harness.findWorkspace(decodeURIComponent(approvalMatch[1]));
        if (!ws || !harness.agentStatus.decide(ws.id, decodeURIComponent(approvalMatch[2]), body.decision)) {
          sendJson(res, 404, { error: "No such pending approval (already decided or timed out)" });
          return;
        }
        sendJson(res, 200, { ok: true });
        return;
      }

      const wsMatch = pathname.match(/^\/api\/workspaces\/([^/]+)(?:\/([^/]+))?$/);
      if (wsMatch) {
        const id = decodeURIComponent(wsMatch[1]);
        const action = wsMatch[2];

        if (!action && req.method === "DELETE") {
          sendJson(res, 200, await harness.removeWorkspace(id));
          return;
        }
        if (action === "changes" && req.method === "GET") {
          sendJson(res, 200, await harness.workspaceChanges(id));
          return;
        }
        if (action === "diff" && req.method === "GET") {
          sendJson(res, 200, await harness.workspaceFileDiff(id, parseDiffPath(url.searchParams.get("path") ?? undefined)));
          return;
        }
        if (action === "checkpoints" && req.method === "GET") {
          sendJson(res, 200, await harness.listWorkspaceCheckpoints(id));
          return;
        }
        if (action === "checkpoints" && req.method === "POST") {
          const body = await readBody(req);
          sendJson(res, 201, await harness.checkpointWorkspace(id, normalizeLabel(body.label, "manual")));
          return;
        }
        if (action === "rollback" && req.method === "POST") {
          const body = await readBody(req);
          sendJson(
            res,
            200,
            await harness.rollbackWorkspace(id, parseCheckpointId(body.checkpoint), {
              force: parseOptionalBool(body.force, "force"),
            })
          );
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
        if (action === "explain" && req.method === "GET") {
          sendJson(res, 200, harness.explainWorkspace(id));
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
          role: typeof body.role === "string" ? body.role : undefined,
          engine: optionalEngine(body.engine),
          templateSlug: optionalTemplateSlug(body.templateSlug),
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
          worktree: parseOptionalBool(body.worktree, "worktree"),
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
          deliver: parseDeliverList(body.deliver),
          notifyOn: parseNotifyOn(body.notifyOn),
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
        if (!harness.findSchedule(schedId)) throw new HttpError(404, `Schedule not found: ${schedId}`);
        if (!action && req.method === "PATCH") {
          const body = await readBody(req);
          sendJson(res, 200, harness.updateSchedule(schedId, parseSchedulePatch(body)));
          return;
        }
        if (action === "toggle" && req.method === "POST") {
          const body = await readBody(req);
          sendJson(res, 200, harness.toggleSchedule(schedId, Boolean(body.enabled)));
          return;
        }
        if ((action === "pause" || action === "resume") && req.method === "POST") {
          sendJson(res, 200, harness.toggleSchedule(schedId, action === "resume"));
          return;
        }
        if (action === "run" && req.method === "POST") {
          sendJson(res, 200, await harness.triggerSchedule(schedId));
          return;
        }
      }

      // ---- Delivery channels (secrets never leave the daemon; only masked targets) ----
      if (pathname === "/api/channels" && req.method === "GET") {
        sendJson(res, 200, await harness.delivery.state(url.searchParams.get("reload") === "1"));
        return;
      }

      const channelTestMatch = pathname.match(/^\/api\/channels\/([^/]+)\/test$/);
      if (channelTestMatch && req.method === "POST") {
        try {
          const result = await harness.delivery.sendTest(decodeURIComponent(channelTestMatch[1]));
          sendJson(res, 200, { ok: true, attempts: result.attempts });
        } catch (err) {
          if (err instanceof DeliveryError) throw new HttpError(502, `Test delivery failed: ${err.message}`);
          throw err;
        }
        return;
      }

      if (pathname === "/api/settings" && req.method === "GET") {
        sendJson(res, 200, harness.getSettings());
        return;
      }

      if (pathname === "/api/settings" && req.method === "PATCH") {
        sendJson(res, 200, await harness.updateSettings(await readBody(req)));
        return;
      }

      if (pathname === "/api/herdr/terminals" && req.method === "GET") {
        sendJson(res, 200, await harness.listHerdrTerminals());
        return;
      }

      if (pathname === "/api/herdr/import" && req.method === "POST") {
        const body = await readBody(req);
        sendJson(res, 201, await harness.importHerdrTerminal(body.address));
        return;
      }

      if (pathname === "/api/skills" && req.method === "GET") {
        sendJson(res, 200, await discoverSkills(harness.store.dataDir));
        return;
      }

      if (pathname === "/api/skills/manager" && req.method === "GET") {
        sendJson(res, 200, await harness.skills.state());
        return;
      }

      if (pathname === "/api/skills/check" && req.method === "POST") {
        sendJson(res, 200, await harness.skills.check());
        return;
      }

      const skillAction = pathname.match(/^\/api\/skills\/(install|update|sync|remove)$/);
      if (skillAction && req.method === "POST") {
        const body = await readBody(req);
        const skills = harness.skills;
        const handlers = {
          install: () => skills.install(body.source),
          update: () => skills.update(body.name),
          sync: () => skills.sync(),
          remove: () => skills.remove(body.name),
        };
        sendJson(res, 200, await handlers[skillAction[1] as keyof typeof handlers]());
        return;
      }

      const spaceRoute = await handleSpaceRoute(harness, req.method ?? "GET", pathname, () => readBody(req));
      if (spaceRoute) {
        sendJson(res, spaceRoute.status, spaceRoute.data);
        return;
      }

      const knowledge = await handleKnowledgeRoute(
        harness,
        req.method ?? "GET",
        url,
        () => readBody(req),
        (err) => err instanceof HttpError
      );
      if (knowledge) {
        sendJson(res, knowledge.status, knowledge.data);
        return;
      }

      // ---- Ops ----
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
      if (err instanceof ScheduleBusyError) {
        sendJson(res, 409, { error: err.message, code: "schedule_busy" });
        return;
      }
      if (err instanceof SkillshareUnavailableError) {
        sendJson(res, 503, { error: err.message, code: "skillshare_unavailable" });
        return;
      }
      if (err instanceof SkillshareCommandError) {
        sendJson(res, 422, { error: err.message, code: "skillshare_failed" });
        return;
      }
      if (err instanceof SkillNotFoundError) {
        sendJson(res, 404, { error: err.message });
        return;
      }
      if (err instanceof HerdrUnavailableError) {
        sendJson(res, 503, { error: err.message, code: "herdr_unavailable" });
        return;
      }
      if (err instanceof HttpError || err instanceof ValidationError) {
        sendJson(res, err instanceof HttpError ? err.status : 400, { error: err.message });
        return;
      }
      if (err instanceof CheckpointError) {
        sendJson(res, 422, { error: err.message, code: "checkpoint_failed" });
        return;
      }
      if (err instanceof ChatBusyError) {
        sendJson(res, 409, { error: err.message, code: "workspace_busy" });
        return;
      }
      if (err instanceof NotFoundError || err instanceof TemplateNotFoundError) {
        sendJson(res, 404, { error: err.message });
        return;
      }
      // Never echo a non-Error throwable: String() of an arbitrary value may carry a stack trace.
      const message = err instanceof Error ? err.message : "Internal server error";
      process.stderr.write(
        `${JSON.stringify({
          ts: new Date().toISOString(),
          level: "error",
          component: "http",
          event: "request_failed",
          method: req.method,
          path: pathname,
          error: errorMessage(err),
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
  // Approvals long-poll only while someone can actually click Allow/Deny.
  harness.agentStatus.setViewerProbe(() => eventClients.size > 0);

  harness.subscribe((evt) => {
    const payload = JSON.stringify(evt);
    for (const client of eventClients) {
      if (client.readyState === client.OPEN) {
        client.send(payload);
      }
    }
  });

  const terminals = new Set<TerminalBridgeHandle>();

  const attachTerminal = async (
    ws: WebSocket,
    wsModel: NonNullable<ReturnType<NakhodaHarness["findWorkspace"]>>
  ): Promise<void> => {
    // The browser sends its size the moment the socket opens; hold frames until the bridge listens.
    const early: RawData[] = [];
    const hold = (data: RawData): void => {
      if (early.length < MAX_EARLY_TERMINAL_FRAMES) early.push(data);
    };
    ws.on("message", hold);
    try {
      const tmuxBin = await harness.tmux.ensureSupported();
      const { sessionName } = await harness.ensureTerminalSession(wsModel);

      // The client may have gone away while the session was being prepared.
      if (ws.readyState !== ws.OPEN) return;
      const bridge = attachTmuxControl(ws, {
        tmuxBin,
        socketName: harness.tmux.getSocketName(),
        sessionName,
        env: tmuxClientEnv(),
      });
      terminals.add(bridge);
      ws.once("close", () => terminals.delete(bridge));
      ws.off("message", hold);
      for (const data of early) ws.emit("message", data, false);
    } finally {
      ws.off("message", hold);
    }
  };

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
      wss.handleUpgrade(req, socket, head, (ws) => {
        // Listeners first: the client may disconnect while the snapshot is being built.
        ws.on("close", () => eventClients.delete(ws));
        ws.on("error", (err) => {
          logEvent("warn", "ws", "events_socket_error", { error: err.message });
        });
        eventClients.add(ws);
        harness.getSnapshot().then(
          (snapshot) => {
            if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(snapshot));
          },
          (err: unknown) => {
            logEvent("error", "ws", "snapshot_failed", { error: errorMessage(err) });
            ws.close(1011, "snapshot failed");
          }
        );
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

      wss.handleUpgrade(req, socket, head, (ws) => {
        attachTerminal(ws, wsModel).catch((err: unknown) => {
          const reason =
            err instanceof TmuxUnsupportedError
              ? "tmux_unsupported"
              : err instanceof ValidationError
                ? "invalid_request"
                : "attach_error";
          logEvent(reason === "attach_error" ? "error" : "warn", "ws", "terminal_attach_failed", {
            workspaceId: wsModel.id,
            reason,
            error: errorMessage(err),
          });
          if (ws.readyState === ws.OPEN) {
            ws.send(JSON.stringify({ type: "error", message: errorMessage(err) }));
            ws.close(1011, "terminal attach failed");
          }
        });
      });
      return;
    }

    rejectUpgrade(socket, 404);
  });

  // ---- Control Socket (Unix domain socket) ----
  const unixServer = net.createServer((conn) => {
    const decoder = new StringDecoder("utf8");
    let buf = "";
    let closed = false;
    // Commands on one connection run in order, like the original sequential loop.
    let queue: Promise<void> = Promise.resolve();
    // A hook waiting on an approval must stop waiting once its process (and connection) is gone.
    const disconnected = new AbortController();

    const reply = (payload: unknown): void => {
      // The CLI may exit mid-turn (e.g. Ctrl-C on `send --wait`); writing then raises EPIPE.
      if (closed || conn.destroyed || !conn.writable) return;
      conn.write(`${JSON.stringify(payload)}\n`);
    };

    const handleLine = async (line: string): Promise<void> => {
      let cmd = "unknown";
      try {
        const req = JSON.parse(line) as { cmd: string; args?: Record<string, unknown> };
        cmd = String(req.cmd);
        const result = await handleSocketCommand(harness, cmd, req.args ?? {}, login, disconnected.signal);
        reply({ ok: true, data: result });
      } catch (err) {
        // The client is gone, so there is nobody to reply to; the hierarchy already logged it.
        if (err instanceof WaitAbortedError) return;
        const msg = errorMessage(err);
        logEvent("error", "control", "command_failed", { cmd, error: msg });
        reply({ ok: false, error: msg });
      }
    };

    conn.on("error", (err) => {
      closed = true;
      logEvent("warn", "control", "connection_error", { error: err.message, code: errorCode(err) });
    });
    conn.on("close", () => {
      closed = true;
      disconnected.abort();
    });

    conn.on("data", (chunk: Buffer) => {
      if (closed) return;
      buf += decoder.write(chunk);
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      if (buf.length > MAX_CONTROL_LINE_CHARS) {
        logEvent("warn", "control", "request_too_large", { limit: MAX_CONTROL_LINE_CHARS });
        reply({ ok: false, error: "Request too large" });
        closed = true;
        buf = "";
        conn.end();
        return;
      }
      for (const line of lines) {
        if (!line.trim()) continue;
        queue = queue.then(() => handleLine(line));
      }
    });
  });

  try {
    // HTTP first: if the port is taken we fail before disturbing any socket file.
    await listenOn(httpServer, options.port, options.host);

    const privateDir = harness.store.privateSocketDir;
    if (privateDir) {
      // $XDG_RUNTIME_DIR/nakhoda holds nothing but the socket; keep it owner-only even if it pre-existed.
      await fs.mkdir(privateDir, { recursive: true, mode: 0o700 });
      await fs.chmod(privateDir, 0o700);
    }
    // The probe above proved nobody is listening, so any file left here is stale.
    await fs.unlink(socketPath).catch((err: unknown) => {
      if (errorCode(err) !== "ENOENT") throw err;
    });
    await listenOn(unixServer, socketPath);
    // The socket is the CLI's trust boundary, so a failed chmod must abort startup.
    await fs.chmod(socketPath, 0o600);
  } catch (err) {
    harness.stop();
    unixServer.close();
    httpServer.close();
    throw err;
  }

  httpServer.on("error", (err) => {
    logEvent("error", "http", "server_error", { error: err.message, code: errorCode(err) });
  });
  unixServer.on("error", (err) => {
    logEvent("error", "control", "server_error", { error: err.message, code: errorCode(err) });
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

  const close = async (): Promise<void> => {
    harness.stop();
    // Detach only: tmux sessions outlive the daemon and are re-attached after a restart.
    for (const bridge of terminals) bridge.dispose();
    for (const client of wss.clients) client.terminate();
    unixServer.close();
    httpServer.close();
    // Upgraded and keep-alive sockets would otherwise keep close() pending forever.
    httpServer.closeAllConnections();
    await harness.store.flush();
  };

  return { harness, httpServer, unixServer, loginUrl: login, close };
}


async function handleSocketCommand(
  harness: NakhodaHarness,
  cmd: string,
  args: Record<string, unknown>,
  login: string,
  signal?: AbortSignal
): Promise<unknown> {
  switch (cmd) {
    case "hook":
      return harness.handleHook(args, signal);
    case "explain":
      return harness.explainWorkspace(String(args.target || ""));
    case "list":
      return harness.store.getState().workspaces;
    case "new":
      return harness.createWorkspace({
        name: typeof args.name === "string" ? args.name : undefined,
        engine: optionalEngine(args.engine),
        backend: parseBackend(args.backend),
        cwd: typeof args.cwd === "string" ? args.cwd : undefined,
        prompt: typeof args.prompt === "string" ? args.prompt : undefined,
        parent: optionalString(args.parent),
        notifyParent: args.notify !== false,
        outliveParent: args.outliveParent === true,
        worktree: parseOptionalBool(args.worktree, "worktree"),
        templateSlug: optionalTemplateSlug(args.templateSlug),
        space: optionalSpaceRef(args.space),
      });
    case "report": {
      const from = optionalString(args.fromWorkspace);
      if (!from) throw new ValidationError("report must run inside a Nakhoda workspace (NAKHODA_WORKSPACE is unset)");
      return harness.hierarchy.report(from, typeof args.message === "string" ? args.message : "");
    }
    case "wait": {
      const target = optionalString(args.target) ?? optionalString(args.fromWorkspace);
      if (!target) throw new ValidationError("wait needs a <target> outside a Nakhoda workspace");
      return harness.hierarchy.waitChildren(target, parseWaitMode(args.children), {
        timeoutMs: parseWaitTimeout(args.timeout),
        signal,
      });
    }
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
      return harness.removeWorkspace(String(args.target || ""));
    case "checkpoint":
      return harness.checkpointWorkspace(String(args.target || ""), normalizeLabel(args.label, "manual"));
    case "checkpoints":
      return harness.listWorkspaceCheckpoints(String(args.target || ""));
    case "changes":
      return harness.workspaceChanges(String(args.target || ""));
    case "diff":
      return harness.workspaceFileDiff(String(args.target || ""), parseDiffPath(args.path));
    case "rollback":
      return harness.rollbackWorkspace(String(args.target || ""), parseCheckpointId(args.checkpoint), {
        force: parseOptionalBool(args.force, "force"),
      });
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
        worktree: parseOptionalBool(args.worktree, "worktree"),
      });
    case "schedule.list":
      return harness.store.getState().schedules;
    case "schedule.pause":
    case "schedule.resume": {
      const target = typeof args.target === "string" ? args.target : "";
      const sched = harness.toggleSchedule(target, cmd === "schedule.resume");
      if (!sched) throw new Error(`Schedule not found: ${target}`);
      return sched;
    }
    case "schedule.run":
      return harness.triggerSchedule(typeof args.target === "string" ? args.target : "");
    case "ops":
      return harness.refreshOps();
    case "login-url":
      // The control socket is 0600-gated, so handing the login URL to the local user is safe.
      return { url: login };
    default: {
      const spaceResult = await handleSpaceSocketCommand(harness, cmd, args);
      if (isSpaceCommandHandled(spaceResult)) return spaceResult;
      const result = await handleKnowledgeSocketCommand(harness, cmd, args);
      if (isHandled(result)) return result;
      throw new Error(`Unknown socket command: ${cmd}`);
    }
  }
}
