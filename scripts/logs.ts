// Read the app logs, readable and filtered.
//   npm run logs                       today's log, then follow new lines
//   npm run logs -- --level warn       warnings and errors only
//   npm run logs -- --store 990001     one store
//   npm run logs -- --source spa       only the browser (spa), server, webhook or job.*
//   npm run logs -- --event zid.       events starting with zid.
//   npm run logs -- --request <id>     one request (id from the X-Request-Id header)
//   npm run logs -- --date 2026-12-17  another day      --no-follow   print and exit
//   npm run logs -- --json             raw JSON lines (for jq)
import { existsSync, openSync, readSync, statSync, watchFile } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
const opt = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const flag = (name: string) => args.includes(`--${name}`);

const ORDER: Record<string, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const minLevel = ORDER[opt("level") ?? "debug"] ?? 10;
const store = opt("store");
const source = opt("source");
const eventPrefix = opt("event");
const requestId = opt("request");
const date = opt("date") ?? new Date().toISOString().slice(0, 10);
const follow = !flag("no-follow");
const raw = flag("json");
const file = join(process.env.LOG_DIR ?? "logs", `app-${date}.log`);

const COLOR: Record<string, string> = { debug: "\x1b[90m", info: "\x1b[36m", warn: "\x1b[33m", error: "\x1b[31m" };
const DIM = "\x1b[2m";
const RESET = "\x1b[0m";
const SKIP = new Set(["ts", "level", "event", "source", "request_id", "store_id"]);

function show(line: string) {
  if (!line.trim()) return;
  let e: Record<string, unknown>;
  try {
    e = JSON.parse(line);
  } catch {
    return;
  }
  if ((ORDER[String(e.level)] ?? 0) < minLevel) return;
  if (store && String(e.store_id ?? "") !== store) return;
  if (source && !String(e.source ?? "").startsWith(source)) return;
  if (eventPrefix && !String(e.event ?? "").startsWith(eventPrefix)) return;
  if (requestId && e.request_id !== requestId) return;
  if (raw) {
    console.log(line);
    return;
  }
  const level = String(e.level);
  const rest = Object.entries(e)
    .filter(([k, v]) => !SKIP.has(k) && v !== undefined && v !== null && !(Array.isArray(v) && v.length === 0))
    .map(([k, v]) => `${k}=${typeof v === "object" ? JSON.stringify(v) : v}`)
    .join(" ");
  console.log(
    `${DIM}${String(e.ts).slice(11, 23)}${RESET} ${COLOR[level] ?? ""}${level.toUpperCase().padEnd(5)}${RESET} ` +
      `${DIM}${String(e.source).padEnd(6)}${RESET} ${e.event}` +
      `${e.store_id ? ` ${DIM}store=${e.store_id}${RESET}` : ""}${e.request_id ? ` ${DIM}req=${e.request_id}${RESET}` : ""}` +
      `${rest ? `  ${rest}` : ""}`,
  );
}

let offset = 0;
let partial = "";
function readNew() {
  if (!existsSync(file)) return;
  const size = statSync(file).size;
  if (size < offset) offset = 0;
  if (size === offset) return;
  const fd = openSync(file, "r");
  const buf = Buffer.alloc(size - offset);
  readSync(fd, buf, 0, buf.length, offset);
  offset = size;
  const lines = (partial + buf.toString("utf8")).split("\n");
  partial = lines.pop() ?? "";
  lines.forEach(show);
}

if (!existsSync(file) && !follow) {
  console.error(`No log file ${file}`);
  process.exit(1);
}
readNew();
if (follow) {
  console.error(`${DIM}following ${file} (Ctrl-C to stop)${RESET}`);
  watchFile(file, { interval: 500 }, readNew);
}
