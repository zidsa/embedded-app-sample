// The session is sent as a Bearer header, never as a cookie (third-party cookies are often
// blocked inside the dashboard iframe). It lives in memory and in sessionStorage (see below),
// never in localStorage.
import { clientLog, isUnloading, setAuthProvider } from "./clientLog.ts";

let session: string | null = null;
let language = "en";
setAuthProvider(() => (session ? `Bearer ${session}` : null));

export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}

export function setLanguage(l: string) {
  language = l;
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = { Accept: "application/json", "Accept-Language": language };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (session) headers.Authorization = `Bearer ${session}`;
  const started = performance.now();
  let res: Response;
  try {
    res = await fetch(`/api${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  } catch (error) {
    if (!isUnloading()) clientLog("error", "api.network_error", String(error), { method, path });
    throw new ApiError(0, "network", "Network error: check your connection and try again.");
  }
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    clientLog(res.status >= 500 ? "error" : "warn", "api.failed", json.message, {
      method, path, status: res.status, code: json.error, request_id: res.headers.get("x-request-id"),
      duration_ms: Math.round(performance.now() - started),
    });
    throw new ApiError(res.status, json.error ?? "error", json.message ?? `Request failed (${res.status})`);
  }
  return json as T;
}

export interface Store {
  id: string;
  name: string;
  url: string;
}

export interface StartResult {
  expiresAt: number;
  store: Store;
  launch: { outcome: "ok" | "grace"; rotated: boolean };
}

// The session survives a reload of the iframe (the launch token is gone by then) by living in
// sessionStorage: scoped to this tab, cleared when it closes, never sent automatically like a
// cookie. Strict CSP keeps third-party scripts away from it.
const SAVED = "stock-pulse.session";

function save(r: StartResult) {
  try {
    sessionStorage.setItem(SAVED, JSON.stringify({ session, store: r.store, launch: r.launch }));
  } catch {
    // storage blocked: the app still works until the page is reloaded
  }
}

/** Exchange the one-time launch token for a session. */
export async function startSession(token: string): Promise<StartResult> {
  const r = await request<StartResult & { session: string }>("POST", "/session", { token });
  session = r.session;
  const result = { expiresAt: r.expiresAt, store: r.store, launch: r.launch };
  save(result);
  return result;
}

/** After a reload without a token: continue the saved session if the server still accepts it. */
export async function resumeSession(): Promise<StartResult | null> {
  let saved: { session: string; store: Store; launch: StartResult["launch"] } | null = null;
  try {
    saved = JSON.parse(sessionStorage.getItem(SAVED) ?? "null");
  } catch {
    return null;
  }
  if (!saved?.session) return null;
  session = saved.session;
  try {
    const r = await request<{ expiresAt: number }>("POST", "/session/renew");
    return { expiresAt: r.expiresAt, store: saved.store, launch: saved.launch };
  } catch {
    dropSession();
    return null;
  }
}

export const renewSession = () => request<{ expiresAt: number; absoluteUntil: number }>("POST", "/session/renew");
export async function endSession() {
  await request("POST", "/session/end").catch(() => undefined);
  dropSession();
}
export function dropSession() {
  session = null;
  try {
    sessionStorage.removeItem(SAVED);
  } catch {
    // ignore
  }
}

export interface Me {
  store: Store;
  settings: { lowStockThreshold: number };
  security: {
    tokenRegisteredAt: number | null;
    activeSessions: number;
    recentLaunches: { at: number; outcome: string; ip: string | null; user_agent: string | null }[];
  };
}
export interface Order {
  id: number;
  code: string;
  status: string;
  total: string;
  customer: string;
  createdAt: string;
}
export interface Product {
  id: string;
  name: string;
  sku: string;
  quantity: number;
  image: string | null;
}

export const getMe = () => request<Me>("GET", "/me");
export const getOrders = () => request<{ orders: Order[]; total: number }>("GET", "/orders");
export const getLowStock = () => request<{ products: Product[]; threshold: number }>("GET", "/products/low-stock");
export const saveThreshold = (lowStockThreshold: number) => request<{ lowStockThreshold: number }>("PUT", "/settings", { lowStockThreshold });
export const revokeAll = (confirm: string) => request<{ ok: boolean; rotated: boolean }>("POST", "/security/revoke-all", { confirm });
