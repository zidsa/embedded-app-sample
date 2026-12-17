// One structured logger for everything the app does.
// Each line is JSON. Lines go to stdout and to logs/app-YYYY-MM-DD.log (kept LOG_RETENTION_DAYS).
// Request id, store id and source are added from the current context.
// Secrets are redacted before anything is written.
import { AsyncLocalStorage } from "node:async_hooks";
import { createWriteStream, mkdirSync, readdirSync, statSync, unlinkSync, type WriteStream } from "node:fs";
import { join } from "node:path";

export type Level = "debug" | "info" | "warn" | "error";
const ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

const LOG_DIR = process.env.LOG_DIR ?? "logs";
const MIN_LEVEL = (process.env.LOG_LEVEL as Level) ?? "info";
const RETENTION_DAYS = Number(process.env.LOG_RETENTION_DAYS ?? 14);
const TO_STDOUT = (process.env.LOG_STDOUT ?? "true") === "true";

interface Context {
  requestId?: string;
  storeId?: string;
  source?: string;
}
const context = new AsyncLocalStorage<Context>();

export const withContext = <T>(ctx: Context, fn: () => T): T => context.run({ ...context.getStore(), ...ctx }, fn);
export function setContext(ctx: Partial<Context>) {
  const current = context.getStore();
  if (current) Object.assign(current, ctx);
}

// ---------------------------------------------------------------- redaction

const SECRET_KEYS = new Set([
  "token", "session", "authorization", "x-manager-token", "access_token", "refresh_token", "code", "state",
  "client_secret", "password", "secret", "x-webhook-secret", "cookie", "set-cookie", "oauth_sealed",
  "merchant_email", "merchant_phone_no",
]);
const SECRET_PATTERNS: [RegExp, string][] = [
  [/([?&](?:token|code|state|session)=)[^&\s"]+/gi, "$1[redacted]"],
  [/(Bearer\s+)[A-Za-z0-9._~+/=-]+/g, "$1[redacted]"],
];

export function redact(value: unknown, depth = 0): unknown {
  if (depth > 6) return "[deep]";
  if (typeof value === "string") {
    let s = value;
    for (const [re, rep] of SECRET_PATTERNS) s = s.replace(re, rep);
    return s.length > 2000 ? `${s.slice(0, 2000)}…[${s.length} chars]` : s;
  }
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => redact(v, depth + 1));
  if (value instanceof Error) return { name: value.name, message: redact(value.message), stack: value.stack?.split("\n").slice(0, 6).join("\n") };
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = SECRET_KEYS.has(k.toLowerCase()) && v ? "[redacted]" : redact(v, depth + 1);
    }
    return out;
  }
  return value;
}

// ---------------------------------------------------------------- daily file

mkdirSync(LOG_DIR, { recursive: true });
let day = "";
let stream: WriteStream | null = null;

function fileFor(now: Date): WriteStream {
  const d = now.toISOString().slice(0, 10);
  if (d !== day || !stream) {
    stream?.end();
    day = d;
    stream = createWriteStream(join(LOG_DIR, `app-${d}.log`), { flags: "a", mode: 0o600 });
    prune();
  }
  return stream;
}

function prune() {
  const cutoff = Date.now() - RETENTION_DAYS * 86_400_000;
  for (const f of readdirSync(LOG_DIR)) {
    const p = join(LOG_DIR, f);
    if (/^app-\d{4}-\d{2}-\d{2}\.log$/.test(f) && statSync(p).mtimeMs < cutoff) unlinkSync(p);
  }
}

// ---------------------------------------------------------------- API

const RESERVED = ["ts", "level", "event", "source", "request_id", "store_id"];

function write(level: Level, event: string, fields: Record<string, unknown> = {}) {
  if (ORDER[level] < ORDER[MIN_LEVEL]) return;
  const now = new Date();
  const ctx = context.getStore() ?? {};
  const extra = redact(fields) as Record<string, unknown>;
  // A field may not overwrite the core keys; it is kept under another name instead.
  if (ctx.storeId && String(extra.store_id ?? "") === ctx.storeId) delete extra.store_id;
  for (const key of RESERVED) {
    if (key in extra && !(key === "store_id" && !ctx.storeId)) {
      extra[`field_${key}`] = extra[key];
      delete extra[key];
    }
  }
  const line = JSON.stringify({
    ts: now.toISOString(),
    level,
    event,
    source: ctx.source ?? "server",
    ...(ctx.requestId ? { request_id: ctx.requestId } : {}),
    ...(ctx.storeId ? { store_id: ctx.storeId } : {}),
    ...extra,
  });
  fileFor(now).write(`${line}\n`);
  if (TO_STDOUT) (level === "error" ? process.stderr : process.stdout).write(`${line}\n`);
}

export const logger = {
  debug: (event: string, fields?: Record<string, unknown>) => write("debug", event, fields),
  info: (event: string, fields?: Record<string, unknown>) => write("info", event, fields),
  warn: (event: string, fields?: Record<string, unknown>) => write("warn", event, fields),
  error: (event: string, fields?: Record<string, unknown>) => write("error", event, fields),
};

/** Catch what would otherwise vanish: crashes, unhandled promises, warnings, shutdown. */
export function captureProcessEvents() {
  process.on("uncaughtException", (error) => {
    logger.error("process.uncaught_exception", { error });
    stream?.end(() => process.exit(1));
  });
  process.on("unhandledRejection", (reason) => logger.error("process.unhandled_rejection", { error: reason }));
  process.on("warning", (w) => {
    if (w.name !== "ExperimentalWarning") logger.warn("process.warning", { name: w.name, message: w.message });
  });
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      logger.info("process.shutdown", { signal });
      stream?.end(() => process.exit(0));
    });
  }
}
