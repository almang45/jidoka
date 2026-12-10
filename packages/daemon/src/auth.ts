import crypto from "node:crypto";
import net from "node:net";
import os from "node:os";
import type http from "node:http";

export const WS_SUBPROTOCOL = "jidoka.v1";
const WS_TOKEN_PREFIX = "token.";

// RFC 7230 token chars only, so the secret can travel inside Sec-WebSocket-Protocol.
const TOKEN_PATTERN = /^[A-Za-z0-9._~-]{32,256}$/;

const STATIC_ALLOWED_ORIGINS = [
  // Vite dev server (pnpm dev / tauri dev)
  "http://127.0.0.1:5173",
  "http://localhost:5173",
  // Tauri v2 webview origins (macOS/Linux, Windows http, Windows https)
  "tauri://localhost",
  "http://tauri.localhost",
  "https://tauri.localhost",
];

export function assertValidToken(token: string, source: string): void {
  if (!TOKEN_PATTERN.test(token)) {
    throw new Error(
      `${source} must be 32-256 characters of [A-Za-z0-9._~-]; refusing to start with a weak or malformed token`
    );
  }
}

export function isLoopbackHost(host: string): boolean {
  const bare = host.replace(/^\[|\]$/g, "");
  if (bare === "localhost") return true;
  if (net.isIPv4(bare)) return bare.startsWith("127.");
  if (net.isIPv6(bare)) return bare === "::1";
  return false;
}

function isWildcardHost(host: string): boolean {
  return host === "0.0.0.0" || host === "::" || host === "[::]";
}

function formatHostForUrl(host: string): string {
  const bare = host.replace(/^\[|\]$/g, "");
  return net.isIPv6(bare) ? `[${bare}]` : bare;
}

/** Origins a browser uses when it loads the UI straight from this daemon. */
function daemonOrigins(host: string, port: number): string[] {
  const hosts = new Set<string>(["127.0.0.1", "localhost", "[::1]"]);
  if (isWildcardHost(host)) {
    // A wildcard bind is reachable via every interface address, so each one is a legitimate own-origin.
    for (const addrs of Object.values(os.networkInterfaces())) {
      for (const addr of addrs ?? []) {
        // Link-local IPv6 needs a zone id, which browsers do not put in Origin.
        if (addr.family === "IPv6" && addr.scopeid) continue;
        hosts.add(formatHostForUrl(addr.address));
      }
    }
    hosts.add(os.hostname());
  } else {
    hosts.add(formatHostForUrl(host));
  }
  return [...hosts].map((h) => `http://${h}:${port}`);
}

export function buildAllowedOrigins(host: string, port: number, extra: string | undefined): Set<string> {
  const fromEnv = (extra ?? "")
    .split(",")
    .map((o) => o.trim().replace(/\/+$/, ""))
    .filter(Boolean);
  return new Set([...daemonOrigins(host, port), ...STATIC_ALLOWED_ORIGINS, ...fromEnv]);
}

export function loginUrl(host: string, port: number, token: string): string {
  const displayHost = isWildcardHost(host) ? "127.0.0.1" : formatHostForUrl(host);
  return `http://${displayHost}:${port}/?token=${encodeURIComponent(token)}`;
}

function safeEqual(candidate: string, expected: string): boolean {
  // Hash first: timingSafeEqual needs equal lengths, and a raw length check would leak the token length.
  const a = crypto.createHash("sha256").update(candidate, "utf8").digest();
  const b = crypto.createHash("sha256").update(expected, "utf8").digest();
  return crypto.timingSafeEqual(a, b);
}

export type AuthFailure = "missing_token" | "invalid_token" | "origin_not_allowed";

export interface AuthLogEntry {
  reason: AuthFailure;
  path: string;
  origin: string | null;
  remote: string | null;
  transport: "http" | "ws";
}

export function logAuthRejection(entry: AuthLogEntry): void {
  process.stderr.write(
    `${JSON.stringify({
      ts: new Date().toISOString(),
      level: "warn",
      component: "auth",
      event: "auth_rejected",
      ...entry,
    })}\n`
  );
}

export class Authenticator {
  constructor(
    private readonly token: string,
    private readonly allowedOrigins: Set<string>
  ) {}

  /** Requests without Origin are non-browser clients (curl, scripts); they still need the token. */
  isOriginAllowed(origin: string | undefined): boolean {
    return origin === undefined || this.allowedOrigins.has(origin);
  }

  checkBearer(req: http.IncomingMessage): AuthFailure | null {
    const header = req.headers.authorization;
    if (!header) return "missing_token";
    const match = /^Bearer\s+(\S+)$/i.exec(header);
    if (!match) return "invalid_token";
    return safeEqual(match[1], this.token) ? null : "invalid_token";
  }

  /** Token rides in Sec-WebSocket-Protocol as "token.<value>" because browsers cannot set WS headers. */
  checkWebSocket(req: http.IncomingMessage): AuthFailure | null {
    if (!this.isOriginAllowed(req.headers.origin)) return "origin_not_allowed";
    const offered = parseSubprotocols(req.headers["sec-websocket-protocol"]);
    if (!offered.includes(WS_SUBPROTOCOL)) return "missing_token";
    const tokenProto = offered.find((p) => p.startsWith(WS_TOKEN_PREFIX));
    if (!tokenProto) return "missing_token";
    return safeEqual(tokenProto.slice(WS_TOKEN_PREFIX.length), this.token) ? null : "invalid_token";
  }
}

export function parseSubprotocols(header: string | string[] | undefined): string[] {
  const raw = Array.isArray(header) ? header.join(",") : header ?? "";
  return raw
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
}
