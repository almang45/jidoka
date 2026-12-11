import { useSyncExternalStore } from "react";

// sessionStorage, not localStorage: the token dies with the tab instead of persisting on disk
// for every future page load, and re-opening the daemon's login URL is cheap.
const STORAGE_KEY = "nakhoda.token";
const WS_SUBPROTOCOL = "nakhoda.v1";

export type AuthState = "unknown" | "ok" | "unauthorized";

let state: AuthState = "unknown";
const listeners = new Set<() => void>();

function setState(next: AuthState): void {
  if (state === next) return;
  state = next;
  for (const l of listeners) l();
}

/** Move ?token= from the address bar into sessionStorage so it never lingers in history or bookmarks. */
export function captureTokenFromUrl(): void {
  const url = new URL(window.location.href);
  const token = url.searchParams.get("token");
  if (token === null) return;
  url.searchParams.delete("token");
  window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
  if (token) {
    window.sessionStorage.setItem(STORAGE_KEY, token);
    setState("unknown");
  }
}

export function getToken(): string | null {
  return window.sessionStorage.getItem(STORAGE_KEY);
}

export function authHeaders(): Record<string, string> {
  const token = getToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
}

/** Browsers cannot set headers on WebSocket, so the token travels as a subprotocol entry. */
export function wsProtocols(): string[] {
  const token = getToken();
  return token ? [WS_SUBPROTOCOL, `token.${token}`] : [WS_SUBPROTOCOL];
}

export function markUnauthorized(): void {
  window.sessionStorage.removeItem(STORAGE_KEY);
  setState("unauthorized");
}

export function markAuthorized(): void {
  setState("ok");
}

export function useAuthState(): AuthState {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => state
  );
}

export class UnauthorizedError extends Error {
  constructor() {
    super("Unauthorized — open the login URL printed by the Nakhoda daemon");
    this.name = "UnauthorizedError";
  }
}
