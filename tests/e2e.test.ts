// End-to-end tests: the real app against the stub Zid, over HTTP.
// Run: npm test
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, test } from "node:test";

const APP = "http://localhost:3199";
const ZID = "http://localhost:4019";
const dir = mkdtempSync(join(tmpdir(), "zid-e2e-"));
const DB = join(dir, "e2e.db");
const LOGS = join(dir, "logs");
const SECRET = "e2e-client-secret";
const WEBHOOK_SECRET = "e2e-webhook-secret";
const procs: ChildProcess[] = [];

const env = {
  ...process.env,
  APP_BASE_URL: APP,
  PORT: "3199",
  ZID_CLIENT_ID: "1000",
  ZID_CLIENT_SECRET: SECRET,
  ZID_APP_ID: "2000",
  ZID_OAUTH_BASE_URL: ZID,
  ZID_API_BASE_URL: ZID,
  APP_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
  STATE_SECRET: "e2e-state-secret",
  WEBHOOK_SECRET,
  DATABASE_PATH: DB,
  LOG_DIR: LOGS,
  LOG_STDOUT: "false",
  PREVIOUS_TOKEN_GRACE_SECONDS: "2",
  MAINTENANCE_EVERY_MINUTES: "0.02", // the maintenance job runs every 1.2 s in tests
  STUB_PORT: "4019",
};

function start(script: string, extra: Record<string, string> = {}) {
  const p = spawn(process.execPath, ["--import", "tsx", script], { env: { ...env, ...extra }, stdio: "ignore" });
  procs.push(p);
}

async function waitFor(url: string) {
  for (let i = 0; i < 100; i++) {
    try {
      await fetch(url);
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  throw new Error(`${url} did not start`);
}

const stubToken = async () => (await (await fetch(`${ZID}/_stub/embedded-url`)).json()) as { token: string; embedded_calls: number };
const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(`${APP}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

/** Full install the way a merchant's browser does it; returns the callback response. */
async function install() {
  const r1 = await fetch(`${APP}/install`, { redirect: "manual" });
  const cookie = (r1.headers.get("set-cookie") ?? "").split(";")[0];
  const r2 = await fetch(r1.headers.get("location")!, { redirect: "manual" });
  return fetch(r2.headers.get("location")!, { redirect: "manual", headers: { cookie } });
}

before(async () => {
  start("scripts/stub-zid.ts");
  await waitFor(`${ZID}/_stub/embedded-url`);
  start("server/index.ts");
  await waitFor(`${APP}/healthz`);
});

after(() => {
  for (const p of procs) p.kill();
});

describe("install (OAuth)", () => {
  test("Redirection URL sends state and a PKCE S256 challenge; cookie is HttpOnly, Lax", async () => {
    const r = await fetch(`${APP}/install`, { redirect: "manual" });
    const location = new URL(r.headers.get("location")!);
    assert.equal(location.searchParams.get("response_type"), "code");
    assert.ok(location.searchParams.get("state"));
    assert.equal(location.searchParams.get("code_challenge_method"), "S256");
    assert.match(r.headers.get("set-cookie") ?? "", /HttpOnly/i);
    assert.match(r.headers.get("set-cookie") ?? "", /SameSite=Lax/i);
  });

  test("callback exchanges the code, registers the first token, redirects into the dashboard", async () => {
    const r = await install();
    assert.equal(r.status, 302);
    assert.equal(r.headers.get("location"), "https://dashboard.zid.sa/lang/stores/990001/apps/2000/embedded");
    assert.ok((await stubToken()).token);
  });

  test("forged state is refused", async () => {
    const r = await fetch(`${APP}/oauth/callback?code=x&state=forged`, { redirect: "manual" });
    assert.equal(r.status, 403);
  });

  test("a tampered PKCE verifier in the cookie is refused (signature)", async () => {
    const r1 = await fetch(`${APP}/install`, { redirect: "manual" });
    const cookie = (r1.headers.get("set-cookie") ?? "").split(";")[0];
    const [name, value] = cookie.split("=");
    const [state, , sig] = decodeURIComponent(value).split(".");
    const r = await fetch(`${APP}/oauth/callback?code=x&state=${state}`, {
      redirect: "manual",
      headers: { cookie: `${name}=${encodeURIComponent(`${state}.attacker.${sig}`)}` },
    });
    assert.equal(r.status, 403);
  });

  test("a callback with no state restarts the install instead of using the code", async () => {
    const r = await fetch(`${APP}/oauth/callback?code=replayed`, { redirect: "manual" });
    assert.equal(r.status, 302);
    assert.equal(r.headers.get("location"), "/install");
  });
});

describe("launch", () => {
  test("ten parallel launches with one token: one wins, the rest use the grace path, one rotation", async () => {
    await install();
    const { token, embedded_calls } = await stubToken();
    const results = await Promise.all(
      Array.from({ length: 10 }, () => post("/api/session", { token }).then((r) => r.json() as Promise<{ launch: { outcome: string } }>)),
    );
    const outcomes = results.map((r) => r.launch.outcome).sort();
    assert.deepEqual(outcomes.filter((o) => o === "ok").length, 1);
    assert.deepEqual(outcomes.filter((o) => o === "grace").length, 9);
    const after = await stubToken();
    assert.equal(after.embedded_calls, embedded_calls + 1, "exactly one new token registered with Zid");
    assert.notEqual(after.token, token);
  });

  test("the new token works; the old one stops after the grace period", async () => {
    const old = (await stubToken()).token;
    assert.equal((await post("/api/session", { token: old })).status, 200);
    const fresh = (await stubToken()).token;
    assert.equal((await post("/api/session", { token: fresh })).status, 200);
    await new Promise((r) => setTimeout(r, 2200));
    assert.equal((await post("/api/session", { token: old })).status, 401);
  });

  test("the embedded page may be framed by Zid only; other pages may not be framed", async () => {
    const page = await fetch(`${APP}/app`, { headers: { "sec-fetch-dest": "iframe" } });
    assert.match(page.headers.get("content-security-policy") ?? "", /frame-ancestors https:\/\/dashboard\.zid\.sa$/);
    assert.equal(page.headers.get("x-frame-options"), null);
    assert.equal(page.headers.get("referrer-policy"), "no-referrer");
    const tab = await fetch(`${APP}/app`, { headers: { "sec-fetch-dest": "document" } });
    assert.equal(tab.status, 403);
    const installPage = await fetch(`${APP}/install`, { redirect: "manual" });
    assert.match(installPage.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
  });
});

describe("session and API", () => {
  async function session() {
    const { token } = await stubToken();
    return ((await (await post("/api/session", { token })).json()) as { session: string }).session;
  }

  test("API needs a session; answers are not cached", async () => {
    assert.equal((await fetch(`${APP}/api/me`)).status, 401);
    const s = await session();
    const r = await fetch(`${APP}/api/me`, { headers: { authorization: `Bearer ${s}` } });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("cache-control"), "no-store");
    assert.equal(r.headers.get("etag"), null);
  });

  test("parallel requests with expired OAuth tokens refresh once (refresh tokens are single-use)", async () => {
    const s = await session();
    const db = new DatabaseSync(DB);
    db.prepare("UPDATE installs SET oauth_expires_at = ?").run(Date.now());
    db.close();
    const statuses = await Promise.all(
      Array.from({ length: 6 }, () => fetch(`${APP}/api/orders`, { headers: { authorization: `Bearer ${s}` } }).then((r) => r.status)),
    );
    assert.deepEqual(statuses, [200, 200, 200, 200, 200, 200]);
  });

  test("revoke-all needs the store name, ends sessions and kills the old token at once", async () => {
    const s = await session();
    const old = (await stubToken()).token;
    const wrong = await post("/api/security/revoke-all", { confirm: "nope" }, { authorization: `Bearer ${s}` });
    assert.equal(wrong.status, 422);
    const ok = await post("/api/security/revoke-all", { confirm: "Test Store" }, { authorization: `Bearer ${s}` });
    assert.equal(ok.status, 200);
    assert.equal((await fetch(`${APP}/api/me`, { headers: { authorization: `Bearer ${s}` } })).status, 401);
    assert.equal((await post("/api/session", { token: old })).status, 401);
    assert.equal((await post("/api/session", { token: (await stubToken()).token })).status, 200);
  });
});

describe("app events", () => {
  const hook = (body: unknown, secret = WEBHOOK_SECRET) =>
    fetch(`${APP}/webhooks/app-events?event=uninstall`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-webhook-secret": secret },
      body: JSON.stringify(body),
    });
  const installed = () => {
    const db = new DatabaseSync(DB);
    const n = (db.prepare("SELECT COUNT(*) AS n FROM installs").get() as { n: number }).n;
    db.close();
    return n;
  };

  test("wrong secret 401; wrong app 422", async () => {
    assert.equal((await hook({ store_id: 990001, app_id: 2000 }, "nope")).status, 401);
    assert.equal((await hook({ store_id: 990001, app_id: 1 })).status, 422);
  });

  test("an uninstall event while the tokens still work only marks the store for a re-check", async () => {
    assert.equal((await hook({ store_id: 990001, app_id: 2000 })).status, 200);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(installed(), 1);
    const db = new DatabaseSync(DB);
    const row = db.prepare("SELECT pending_removal_at FROM installs").get() as { pending_removal_at: number | null };
    db.close();
    assert.ok(row.pending_removal_at, "store marked pending removal");
  });

  test("once Zid revokes the tokens, the maintenance job removes the store without a second event", async () => {
    await fetch(`${ZID}/_stub/uninstall`, { method: "POST" });
    await new Promise((r) => setTimeout(r, 3000));
    assert.equal(installed(), 0);
  });
});

describe("logs", () => {
  test("no secret ever reaches the log files", () => {
    const text = readdirSync(LOGS).map((f) => readFileSync(join(LOGS, f), "utf8")).join("\n");
    assert.ok(text.length > 1000, "logs were written");
    for (const leak of [SECRET, "Bearer auth-", "ref-", "mgr-", "code-", "e2e-state-secret", WEBHOOK_SECRET]) {
      assert.equal(text.includes(leak), false, `log contains ${leak}`);
    }
  });
});
