// Sends the SPA's logs and browser errors to the server, which writes them with the app logs.
// Batched every 3 s (and on page hide via sendBeacon). Never sends tokens or sessions.

type Level = "debug" | "info" | "warn" | "error";
interface Entry {
  level: Level;
  event: string;
  message?: string;
  detail?: Record<string, unknown>;
  ts: string;
  pageSession: string;
}

const pageSession = Math.random().toString(36).slice(2, 10); // ties one page load's lines together
let queue: Entry[] = [];
let authHeader: () => string | null = () => null;

export function setAuthProvider(fn: () => string | null) {
  authHeader = fn;
}

const scrub = (s: string) =>
  s.replace(/([?&](?:token|code|state|session)=)[^&\s"]+/gi, "$1[redacted]").replace(/(Bearer\s+)\S+/g, "$1[redacted]");

// Requests cut off because the merchant left or reloaded the page are not errors.
let unloading = false;
window.addEventListener("pagehide", () => (unloading = true));
window.addEventListener("beforeunload", () => (unloading = true));
export const isUnloading = () => unloading;

export function clientLog(level: Level, event: string, message?: string, detail?: Record<string, unknown>) {
  queue.push({ level, event, message: message ? scrub(message) : undefined, detail, ts: new Date().toISOString(), pageSession });
  if (level === "error" || queue.length >= 20) void flush();
  if (import.meta.env.DEV) console[level === "debug" ? "log" : level](`[${event}]`, message ?? "", detail ?? "");
}

async function flush() {
  if (!queue.length) return;
  const entries = queue.splice(0, 20);
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  const auth = authHeader();
  if (auth) headers.Authorization = auth;
  try {
    await fetch("/api/client-log", { method: "POST", headers, body: JSON.stringify({ entries }), keepalive: true });
  } catch {
    // logging must never break the app
  }
}

setInterval(() => void flush(), 3000);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden" && queue.length) {
    navigator.sendBeacon?.("/api/client-log", new Blob([JSON.stringify({ entries: queue.splice(0, 20) })], { type: "application/json" }));
  }
});

// Browser errors nobody caught.
window.addEventListener("error", (e) =>
  clientLog("error", "window.error", e.message, { file: e.filename?.split("?")[0], line: e.lineno, col: e.colno, stack: e.error?.stack?.slice(0, 1500) }),
);
window.addEventListener("unhandledrejection", (e) =>
  clientLog("error", "window.unhandled_rejection", String(e.reason?.message ?? e.reason), { stack: e.reason?.stack?.slice(0, 1500) }),
);
// CSP blocks (a script or frame the policy refused).
document.addEventListener("securitypolicyviolation", (e) =>
  clientLog("warn", "csp.violation", e.violatedDirective, { blocked: e.blockedURI, directive: e.effectiveDirective }),
);
