// Run the fake Zid and this app together, wired to each other. Works on macOS, Linux and Windows.
//   npm run local          (ports from .env: PORT for the app, STUB_PORT for the fake Zid)
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync } from "node:fs";

if (!existsSync(".env")) {
  console.error("No .env yet: run npm run init-env first.");
  process.exit(1);
}
process.loadEnvFile(".env");

const appPort = process.env.PORT ?? "3000";
const stubPort = process.env.STUB_PORT ?? "4010";
const app = `http://localhost:${appPort}`;
const zid = `http://localhost:${stubPort}`;

const children: ChildProcess[] = [];

function run(name: string, color: number, script: string, env: Record<string, string>) {
  const child = spawn(process.execPath, ["--import", "tsx", script], {
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const prefix = `\x1b[${color}m${name.padEnd(3)}\x1b[0m |`;
  const forward = (chunk: Buffer) => {
    for (const line of chunk.toString().split("\n")) if (line.trim()) console.log(`${prefix} ${line}`);
  };
  child.stdout.on("data", forward);
  child.stderr.on("data", forward);
  child.on("exit", (code) => {
    console.log(`${prefix} exited (${code ?? "signal"})`);
    stop(code ?? 0);
  });
  children.push(child);
}

function stop(code = 0) {
  for (const c of children) if (c.exitCode === null) c.kill();
  process.exit(code);
}
process.on("SIGINT", () => stop());
process.on("SIGTERM", () => stop());

run("zid", 35, "scripts/stub-zid.ts", { STUB_PORT: stubPort, STUB_APP_URL: app });
run("app", 36, "server/index.ts", {
  PORT: appPort,
  APP_BASE_URL: app,
  ZID_OAUTH_BASE_URL: zid,
  ZID_API_BASE_URL: zid,
  FRAME_ANCESTORS: zid,
  ZID_APP_ID: "", // never redirect a local install to the real dashboard
  DATABASE_PATH: "data/local.db",
});

console.log(`\nFake Zid:       ${zid}`);
console.log(`Install:        ${app}/install`);
console.log(`Mock dashboard: ${zid}/dashboard  (after installing)\n`);
