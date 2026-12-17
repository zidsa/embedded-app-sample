import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import cookieParser from "cookie-parser";
import express, { type NextFunction, type Request, type Response } from "express";
import rateLimit from "express-rate-limit";
import helmet from "helmet";
import { config } from "./config.ts";
import { decrypt, pkceChallenge, randomToken, safeEqual, sha256, sign } from "./crypto.ts";
import { installs, launches, sessions } from "./db.ts";
import { page } from "./pages.ts";
import { captureProcessEvents, logger, setContext, withContext } from "./logger.ts";
import { createSession, freshOAuth, maintenanceJob, oauthExpiry, redeemLaunchToken, rotateNow, sealOAuth } from "./tokens.ts";
import { type OAuthTokens, ZidError, ZidUnreachableError, authorizeUrl, exchangeCode, getStore, listLowStockProducts, listOrders, setEmbeddedToken } from "./zid.ts";

const WEB_DIR = join(import.meta.dirname, "..", "dist", "web");
const STATE_COOKIE = "zid_oauth_state";
const RESTART_COOKIE = "zid_oauth_restart";

const app = express();
// Which proxy hops may set X-Forwarded-For (rate limits and launch IPs depend on it).
app.set("trust proxy", /^\d+$/.test(config.trustProxy) ? Number(config.trustProxy) : config.trustProxy);
app.disable("x-powered-by");
app.set("etag", false); // API answers carry per-store data: never cached, never 304
// Security headers. Framing is refused everywhere by default; only the embedded page allows Zid.
app.use(helmet({ contentSecurityPolicy: false, frameguard: false, crossOriginEmbedderPolicy: false }));
app.use((_req, res, next) => {
  res.set("Content-Security-Policy", "frame-ancestors 'none'");
  next();
});
app.use(cookieParser());
app.use(express.json({ limit: "20kb" }));

captureProcessEvents();

// Every request: one id, one access log line when it finishes. The path is logged without its
// query string, which carries the launch token and OAuth code.
app.use((req, res, next) => {
  const requestId = randomToken(9);
  res.set("X-Request-Id", requestId);
  const started = process.hrtime.bigint();
  const path = req.path; // full path, before routers rewrite req.url
  withContext({ requestId, source: "server" }, () => {
    res.on("finish", () => {
      if (path.startsWith("/assets/")) return;
      const status = res.statusCode;
      const fields = {
        method: req.method,
        path,
        query_keys: Object.keys(req.query ?? {}),
        status,
        duration_ms: Number((process.hrtime.bigint() - started) / 1_000_000n),
        ip: req.ip,
        user_agent: req.get("user-agent"),
        sec_fetch_dest: req.get("sec-fetch-dest"),
        referer_origin: originOf(req.get("referer")),
        origin: req.get("origin"),
      };
      if (status >= 500) logger.error("http.request", fields);
      else if (status >= 400) logger.warn("http.request", fields);
      else logger.info("http.request", fields);
    });
    next();
  });
});

function originOf(url: string | undefined) {
  try {
    return url ? new URL(url).origin : undefined;
  } catch {
    return "invalid";
  }
}

const csp = (frameAncestors: string) =>
  [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: https:",
    "font-src 'self' data:",
    "connect-src 'self'",
    "base-uri 'none'",
    "form-action 'self'",
    "object-src 'none'",
    `frame-ancestors ${frameAncestors}`,
  ].join("; ");

/** Pages that must never be framed. */
function standalone(res: Response) {
  res.set({ "Content-Security-Policy": csp("'none'"), "Referrer-Policy": "no-referrer", "Cache-Control": "no-store" });
}

app.get("/healthz", (_req, res) => {
  res.json({ status: "ok" });
});

app.get("/", (req, res) => {
  // The App URL may be set to the bare domain: when the dashboard frames it, serve the app.
  if (req.get("sec-fetch-dest") === "iframe" || "token" in req.query) {
    sendSpa(req, res);
    return;
  }
  standalone(res);
  res.send(page("Stock Pulse (test app)", `<p>This is a test embedded app for Zid. Install it from the Zid App Market,
    then open it from <b>Apps</b> in your Zid dashboard.</p>`));
});

// ---------------------------------------------------------------- install (OAuth)

/** Redirection URL: send the merchant straight to Zid's authorization page. */
// The dashboard opens the Redirection URL in a new top-level tab, so a SameSite=Lax cookie comes
// back on the callback (a top-level GET from oauth.zid.sa). The cookie binds state and the PKCE
// verifier to this browser; it is HMAC-signed and lives 10 minutes, the life of a Zid auth code.
app.get("/install", (_req, res) => {
  const state = randomToken(24);
  const verifier = config.usePkce ? randomToken(48) : "";
  logger.info("install.started", { pkce: config.usePkce });
  const value = `${state}.${verifier}`;
  res.cookie(STATE_COOKIE, `${value}.${sign(value)}`, {
    httpOnly: true,
    secure: config.isHttps,
    sameSite: "lax",
    maxAge: 10 * 60_000,
    path: "/oauth",
  });
  res.set("Cache-Control", "no-store");
  res.redirect(302, authorizeUrl(state, verifier ? pkceChallenge(verifier) : undefined));
});

/** The PKCE verifier when the cookie is genuine and its state matches; otherwise null. */
function checkState(cookie: string | undefined, state: string): { verifier: string } | null {
  if (!cookie || !state) return null;
  const [value, verifier, signature] = cookie.split(".");
  if (!value || signature === undefined) return null;
  const ok = safeEqual(signature, sign(`${value}.${verifier}`)) && safeEqual(value, state);
  return ok ? { verifier } : null;
}

/** Callback URL: exchange the code, register the first embedded token. */
app.get("/oauth/callback", async (req, res) => {
  standalone(res);
  const code = String(req.query.code ?? "");
  const state = String(req.query.state ?? "");
  const cookie = req.cookies[STATE_COOKIE] as string | undefined;
  res.clearCookie(STATE_COOKIE, { path: "/oauth" });
  if (state) res.clearCookie(RESTART_COOKIE, { path: "/oauth" });

  logger.info("install.callback", { has_code: !!code, zid_error: req.query.error ? String(req.query.error) : undefined });
  if (req.query.error || !code) {
    logger.warn("install.no_code", { zid_error: req.query.error ? String(req.query.error) : undefined });
    res.status(400).send(page("Installation not completed", "<p>No authorization code was received. Start the installation again from the Zid App Market.</p>"));
    return;
  }
  // The Zid dashboard always opens the Redirection URL (/install), which sets the state cookie, so
  // every genuine callback carries a matching state. A callback without state (a stale tab, a
  // bookmark, a replay) is never trusted: the install is restarted once through /install instead.
  if (!state && !cookie) {
    if (req.cookies[RESTART_COOKIE]) {
      logger.warn("install.no_state_after_restart");
      res.clearCookie(RESTART_COOKIE, { path: "/oauth" });
      res.status(400).send(page("Installation not completed", "<p>The installation could not be verified. Start it again from the Zid App Market.</p>"));
      return;
    }
    logger.warn("install.no_state_restarting");
    res.cookie(RESTART_COOKIE, "1", { httpOnly: true, secure: config.isHttps, sameSite: "lax", maxAge: 2 * 60_000, path: "/oauth" });
    res.redirect(302, "/install");
    return;
  }
  const checked = checkState(cookie, state);
  if (!checked) {
    logger.warn("install.state_mismatch", { has_cookie: !!cookie, has_state: !!state });
    res.status(403).send(page("Installation refused", "<p>The request could not be verified (state mismatch). Start the installation again from the Zid App Market.</p>"));
    return;
  }

  let storeId = "";
  try {
    const oauth = await exchangeCode(code, checked.verifier || undefined); // once, never retried
    const store = await getStore(oauth);
    if (!/^\d+$/.test(String(store?.id ?? ""))) throw new ZidError(200, "store id missing in store response", "GET /v1/managers/account/store");
    storeId = String(store.id);
    setContext({ storeId });
    logger.info("install.store_identified", { store_name: store.title });
    const firstToken = randomToken(32);
    await setEmbeddedToken(oauth, storeId, firstToken);
    const now = Date.now();
    installs.upsert({
      store_id: storeId,
      store_name: String(store.title ?? ""),
      store_url: String(store.url ?? ""),
      oauth_sealed: sealOAuth(oauth, storeId),
      oauth_expires_at: oauthExpiry(oauth),
      current_hash: sha256(firstToken),
      now,
    });
    sessions.endAllForStore(storeId);
    logger.info("install.completed", { first_token_registered: true });
  } catch (error) {
    const detail = error instanceof ZidError ? `${error.message}: ${error.body.slice(0, 200)}` : error instanceof Error ? error.message : String(error);
    logger.error("install.failed", { error: detail });
    res.status(502).send(page("Installation failed", `<p>Zid did not complete the installation.</p><pre>${escapeHtml(detail)}</pre>
      <p>Check that the app has the <code>embedded_apps_tokens_write</code> and <code>third_store_details_read</code> scopes.</p>`));
    return;
  }

  if (config.appId) {
    // "lang" is not a real locale on purpose: the dashboard swaps it for the merchant's last-used
    // language (ar-sa / en-sa); naming one here would switch their dashboard language.
    const target = `${config.dashboardUrl}/lang/stores/${storeId}/apps/${config.appId}/embedded`;
    logger.info("install.redirect_to_dashboard", { target });
    res.redirect(302, target);
    return;
  }
  res.send(page("Installed", "<p>Stock Pulse is installed. Open it from <b>Apps</b> in your Zid dashboard.</p>"));
});

// ---------------------------------------------------------------- the embedded page (App URL)

function sendSpa(req: Request, res: Response) {
  const index = join(WEB_DIR, "index.html");
  // A link opened in a normal tab sends Sec-Fetch-Dest: document. Browsers that send the header
  // and are not framing the page are refused. Pages cannot set Sec-* headers, but non-browser
  // clients can send anything: this stops casual reuse of a copied link only.
  const dest = req.get("sec-fetch-dest");
  if (config.requireIframe && dest && dest !== "iframe") {
    logger.warn("app_page.refused_outside_iframe", { sec_fetch_dest: dest, had_token: "token" in req.query });
    standalone(res);
    res.status(403).send(page("Open from your Zid dashboard", "<p>This app works only inside the Zid dashboard. Open it from <b>Apps</b>.</p>"));
    return;
  }
  if (!existsSync(index)) {
    res.status(503).send("SPA not built: run npm run build");
    return;
  }
  res.set({
    "Content-Security-Policy": csp(config.frameAncestors),
    "Referrer-Policy": "no-referrer",
    "Cache-Control": "no-store",
  });
  logger.info("app_page.served", { had_token: "token" in req.query, language: String(req.query.language ?? "") });
  res.type("html").send(readFileSync(index, "utf8"));
}

app.get("/app", sendSpa);
app.use("/assets", express.static(join(WEB_DIR, "assets"), { immutable: true, maxAge: "1y", index: false }));

// ---------------------------------------------------------------- API for the SPA

const api = express.Router();

const launchLimiter = rateLimit({ windowMs: 60_000, limit: 20, standardHeaders: "draft-8", legacyHeaders: false });

/** Swap the one-time launch token for a session. */
api.post("/session", launchLimiter, async (req, res) => {
  const token = typeof req.body?.token === "string" ? req.body.token : "";
  const result = await redeemLaunchToken(token);
  if (!result.ok) {
    launches.log(null, "rejected", req.ip, req.get("user-agent"));
    logger.warn("session.start_refused");
    res.status(401).json({ error: "invalid_launch", message: "Open the app again from your Zid dashboard." });
    return;
  }
  setContext({ storeId: result.install.store_id });
  launches.log(result.install.store_id, result.outcome, req.ip, req.get("user-agent"));
  const { session, expiresAt } = createSession(result.install.store_id);
  res.json({
    session,
    expiresAt,
    store: { id: result.install.store_id, name: result.install.store_name, url: result.install.store_url },
    launch: { outcome: result.outcome, rotated: result.rotated },
  });
});

interface Authed extends Request {
  storeId?: string;
  sessionHash?: string;
}

function requireSession(req: Authed, res: Response, next: NextFunction) {
  const header = req.get("authorization") ?? "";
  const id = header.startsWith("Bearer ") ? header.slice(7) : "";
  const s = id ? sessions.get(sha256(id), Date.now()) : undefined;
  if (!s || !installs.get(s.store_id)) {
    logger.warn("session.invalid", { had_bearer: !!id });
    res.status(401).json({ error: "session_expired", message: "Your session ended. Open the app again from your Zid dashboard." });
    return;
  }
  req.storeId = s.store_id; // the store always comes from the session, never from the request
  setContext({ storeId: s.store_id });
  req.sessionHash = s.id_hash;
  next();
}

// Answers from the API carry one store's data: never cached anywhere.
api.use((_req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
});

api.post("/session/renew", requireSession, (req: Authed, res) => {
  const s = sessions.get(req.sessionHash!, Date.now())!;
  const expiresAt = Math.min(Date.now() + config.sessionIdleMinutes * 60_000, s.absolute_until);
  sessions.touch(s.id_hash, expiresAt);
  logger.info("session.renewed", { expires_in_s: Math.round((expiresAt - Date.now()) / 1000) });
  res.json({ expiresAt, absoluteUntil: s.absolute_until });
});

api.post("/session/end", requireSession, (req: Authed, res) => {
  sessions.touch(req.sessionHash!, 0);
  logger.info("session.ended_by_user");
  res.json({ ok: true });
});

const lang = (req: Request) => (req.get("accept-language")?.startsWith("ar") ? "ar" : "en");

api.get("/me", requireSession, (req: Authed, res) => {
  const i = installs.get(req.storeId!)!;
  res.json({
    store: { id: i.store_id, name: i.store_name, url: i.store_url },
    settings: { lowStockThreshold: i.low_stock_threshold },
    security: {
      tokenRegisteredAt: i.token_registered_at,
      activeSessions: sessions.countForStore(i.store_id, Date.now()),
      recentLaunches: launches.recent(i.store_id, 8),
    },
  });
});

function zidFailure(res: Response, error: unknown) {
  if (error instanceof ZidError) {
    logger.warn("api.zid_error_returned", { zid_status: error.status, error: error.message });
    res.status(502).json({ error: "zid_error", status: error.status, message: error.message });
    return;
  }
  if (error instanceof ZidUnreachableError) {
    // Zid did not answer in time, or the connection failed: not a bug in this app.
    logger.warn("api.zid_unreachable", { error: error.message });
    res.status(504).json({ error: "zid_error", status: 504, message: "Zid did not answer in time" });
    return;
  }
  logger.error("api.unexpected_error", { error });
  res.status(500).json({ error: "server_error" });
}

const pick = (v: unknown, l: string): string =>
  v && typeof v === "object" ? String((v as Record<string, unknown>)[l] ?? (v as Record<string, unknown>).en ?? (v as Record<string, unknown>).ar ?? "") : String(v ?? "");

api.get("/orders", requireSession, async (req: Authed, res) => {
  try {
    const install = installs.get(req.storeId!)!;
    const json = await listOrders(await freshOAuth(install.store_id), install.store_id, lang(req));
    const orders = (json.orders ?? []).map((o: Record<string, any>) => ({
      id: o.id,
      code: o.code ?? o.id,
      status: pick(o.order_status?.name ?? o.order_status?.code ?? o.order_status, lang(req)),
      total: o.order_total_string ?? `${o.order_total ?? ""} ${o.currency_code ?? ""}`.trim(),
      customer: o.customer?.name ?? "",
      createdAt: o.created_at ?? "",
    }));
    res.json({ orders, total: json.total_order_count ?? json.pagination?.total ?? orders.length });
  } catch (error) {
    zidFailure(res, error);
  }
});

api.get("/products/low-stock", requireSession, async (req: Authed, res) => {
  try {
    const install = installs.get(req.storeId!)!;
    const json = await listLowStockProducts(await freshOAuth(install.store_id), install.store_id, install.low_stock_threshold, lang(req));
    const products = (json.results ?? [])
      .filter((p: Record<string, any>) => !p.is_infinite)
      .map((p: Record<string, any>) => ({
        id: p.id,
        name: pick(p.name, lang(req)),
        sku: p.sku ?? "",
        quantity: p.quantity ?? 0,
        image: p.images?.[0]?.image?.thumbnail ?? p.main_image?.image?.thumbnail ?? null,
      }));
    res.json({ products, threshold: install.low_stock_threshold });
  } catch (error) {
    zidFailure(res, error);
  }
});

api.put("/settings", requireSession, (req: Authed, res) => {
  const value = Number(req.body?.lowStockThreshold);
  if (!Number.isInteger(value) || value < 0 || value > 10_000) {
    res.status(422).json({ error: "invalid", message: "lowStockThreshold must be a whole number from 0 to 10000" });
    return;
  }
  installs.setThreshold(req.storeId!, value);
  logger.info("settings.updated", { low_stock_threshold: value });
  res.json({ lowStockThreshold: value });
});

/** Sensitive action with step-up: the merchant must type the store name. */
api.post("/security/revoke-all", requireSession, async (req: Authed, res) => {
  const install = installs.get(req.storeId!)!;
  const confirm = String(req.body?.confirm ?? "").trim();
  if (!install.store_name || confirm !== install.store_name) {
    logger.warn("security.revoke_all.confirmation_mismatch");
    res.status(422).json({ error: "confirmation_mismatch", message: "Type the store name exactly to confirm." });
    return;
  }
  // The old token stops working at once, even if registering the new one fails (the job retries).
  sessions.endAllForStore(install.store_id);
  const rotated = await rotateNow(install.store_id, false);
  logger.warn("security.revoke_all.done", { rotated });
  res.json({ ok: true, rotated });
});

// Logs and errors from the SPA in the merchant's browser. Accepted with or without a session (a
// failed launch has none). The store comes from the session when there is one, never the body.
const clientLogLimiter = rateLimit({ windowMs: 60_000, limit: 60, standardHeaders: "draft-8", legacyHeaders: false });
const CLIENT_LEVELS = new Set(["debug", "info", "warn", "error"]);
api.post("/client-log", clientLogLimiter, (req, res) => {
  const header = req.get("authorization") ?? "";
  const id = header.startsWith("Bearer ") ? header.slice(7) : "";
  const s = id ? sessions.get(sha256(id), Date.now()) : undefined;
  const entries = Array.isArray(req.body?.entries) ? req.body.entries.slice(0, 20) : [];
  withContext({ source: s ? "spa" : "spa.anonymous", storeId: s?.store_id }, () => {
    for (const e of entries) {
      let level: "debug" | "info" | "warn" | "error" = CLIENT_LEVELS.has(e?.level) ? e.level : "info";
      if (!s && level === "error") level = "warn"; // no session: cannot raise error-level alerts
      const detailJson = e?.detail && typeof e.detail === "object" ? JSON.stringify(e.detail) : "";
      const event = `spa.${String(e?.event ?? "log").replace(/[^a-z0-9_.-]/gi, "").slice(0, 60)}`;
      logger[level](event, {
        message: String(e?.message ?? "").slice(0, 500),
        detail: detailJson && detailJson.length <= 2000 ? e.detail : detailJson ? "[too large]" : undefined,
        client_ts: typeof e?.ts === "string" ? e.ts.slice(0, 30) : undefined,
        page_session: typeof e?.pageSession === "string" ? e.pageSession.slice(0, 20) : undefined,
        user_agent: req.get("user-agent"),
      });
    }
  });
  res.status(204).end();
});

app.use("/api", api);

// ---------------------------------------------------------------- app events (Partner Dashboard > Webhooks)

/** Uninstall and refund remove the app; App events carry no signature, so check our own secret header. */
// Zid checks the endpoint when the webhook group is saved.
app.get("/webhooks/app-events", (req, res) => {
  logger.info("webhook.endpoint_check", { app_event: String(req.query.event ?? "") });
  res.json({ ok: true });
});

app.post("/webhooks/app-events", (req, res) => {
  const secret = req.get("x-webhook-secret") ?? "";
  if (!safeEqual(secret, config.webhookSecret)) {
    logger.warn("webhook.bad_secret", { app_event: String(req.query.event ?? ""), had_header: !!secret });
    res.status(401).json({ error: "unauthorized" });
    return;
  }
  const storeId = String(req.body?.store_id ?? "");
  const event = String(req.query.event ?? "");
  const appId = String(req.body?.app_id ?? "");
  setContext({ storeId: /^\d+$/.test(storeId) ? storeId : undefined, source: "webhook" });
  logger.info("webhook.received", { app_event: event, app_id: appId, plan_name: req.body?.plan_name, status: req.body?.status });
  if (config.appId && appId !== config.appId) {
    logger.warn("webhook.wrong_app", { app_id: appId });
    res.status(422).json({ error: "wrong_app" });
    return;
  }
  res.json({ ok: true }); // answer first (Zid waits 30 s at most); handling is idempotent
  if (/^\d+$/.test(storeId) && (event === "uninstall" || event === "refunded")) void confirmRemoval(storeId, event);
  else logger.info("webhook.ignored", { app_event: event });
});

/**
 * Delete a store only when Zid confirms the app is gone: uninstall revokes the store's tokens, so
 * Zid answers 401/403. A forged event (someone who learned the header secret) cannot wipe a store
 * whose tokens still work.
 */
async function confirmRemoval(storeId: string, event: string) {
  const install = installs.get(storeId);
  if (!install) {
    logger.info("webhook.already_removed", { app_event: event });
    return;
  }
  try {
    await getStore(JSON.parse(decrypt(install.oauth_sealed, storeId)) as OAuthTokens);
    logger.warn("webhook.removal_not_confirmed", { app_event: event, reason: "tokens still valid" });
  } catch (error) {
    if (error instanceof ZidError && (error.status === 401 || error.status === 403)) {
      installs.remove(storeId);
      logger.warn("webhook.store_removed", { app_event: event, confirmed_by: `zid_${error.status}` });
    } else {
      logger.error("webhook.removal_check_failed", { app_event: event, error });
    }
  }
}

app.use((_req, res) => {
  res.status(404).json({ error: "not_found" });
});

// Anything thrown in a route (Express 5 forwards async errors here).
app.use((error: unknown, req: Request, res: Response, _next: NextFunction) => {
  const status = (error as { status?: number }).status ?? 500;
  logger.error("http.unhandled_error", { method: req.method, path: req.path, status, error });
  if (!res.headersSent) res.status(status).json({ error: status === 400 ? "bad_request" : "server_error" });
});

function escapeHtml(s: string) {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

app.listen(config.port, () => {
  logger.info("process.started", {
    port: config.port,
    base_url: config.baseUrl,
    zid_oauth: config.oauthBaseUrl,
    zid_api: config.apiBaseUrl,
    frame_ancestors: config.frameAncestors,
    require_iframe: config.requireIframe,
    pkce: config.usePkce,
    trust_proxy: config.trustProxy,
    node: process.version,
  });
  setTimeout(() => void maintenanceJob(), 10_000);
  setInterval(() => void maintenanceJob(), config.maintenanceEveryMinutes * 60_000);
});
