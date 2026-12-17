// A fake Zid (OAuth + the Merchant API calls the app uses) for local end-to-end runs.
// It behaves like the real one where it matters for security: state is echoed, PKCE is verified
// when a challenge was sent, codes are single-use and expire after 10 minutes, refresh tokens are
// single-use (rotated), and uninstall revokes every token of the store.
// Run: npm run stub   then point ZID_OAUTH_BASE_URL and ZID_API_BASE_URL at http://localhost:4010
import { createHash, randomBytes } from "node:crypto";
import express from "express";

const app = express();
app.use(express.urlencoded({ extended: false }));
app.use(express.json());

const STORE = { id: 990001, title: "Test Store", url: "https://test-store.zid.store/" };
const rnd = () => randomBytes(12).toString("hex");

let embeddedToken: string | null = null;
const codes = new Map<string, { challenge?: string; redirectUri: string; expires: number }>();
const validAuth = new Set<string>(); // live `authorization` values
const validRefresh = new Set<string>(); // live refresh tokens (single use)
let embeddedCalls = 0;

app.get("/oauth/authorize", (req, res) => {
  const code = `code-${rnd()}`;
  codes.set(code, {
    challenge: req.query.code_challenge ? String(req.query.code_challenge) : undefined,
    redirectUri: String(req.query.redirect_uri),
    expires: Date.now() + 10 * 60_000,
  });
  const target = new URL(String(req.query.redirect_uri));
  target.searchParams.set("code", code);
  if (req.query.state) target.searchParams.set("state", String(req.query.state)); // echoed only when sent
  res.redirect(302, target.toString());
});

function issue(res: express.Response) {
  const auth = `auth-${rnd()}`;
  const refresh = `ref-${rnd()}`;
  validAuth.add(auth);
  validRefresh.add(refresh);
  res.json({ authorization: auth, access_token: `mgr-${rnd()}`, refresh_token: refresh, expires_in: 94694400 });
}

app.post("/oauth/token", (req, res) => {
  if (req.body.client_secret !== process.env.ZID_CLIENT_SECRET) {
    res.status(401).json({ error: "invalid_client" });
    return;
  }
  if (req.body.grant_type === "authorization_code") {
    const entry = codes.get(req.body.code);
    codes.delete(req.body.code); // single use
    if (!entry || entry.expires < Date.now() || entry.redirectUri !== req.body.redirect_uri) {
      res.status(400).json({ error: "invalid_grant" });
      return;
    }
    if (entry.challenge) {
      const expected = createHash("sha256").update(String(req.body.code_verifier ?? "")).digest("base64url");
      if (expected !== entry.challenge) {
        res.status(400).json({ error: "invalid_grant", hint: "Failed to verify code_verifier" });
        return;
      }
    }
    issue(res);
    return;
  }
  if (req.body.grant_type === "refresh_token") {
    if (!validRefresh.delete(req.body.refresh_token)) {
      res.status(401).json({ error: "invalid_request", message: "The refresh token is invalid." });
      return;
    }
    issue(res);
    return;
  }
  res.status(400).json({ error: "unsupported_grant_type" });
});

const authed = (req: express.Request) => validAuth.has((req.get("authorization") ?? "").replace("Bearer ", ""));
const guard: express.RequestHandler = (req, res, next) => {
  if (!authed(req)) {
    res.status(401).json({ message: "Unauthenticated" });
    return;
  }
  next();
};

app.get("/v1/managers/account/store", guard, (_req, res) => {
  res.json({ store: STORE });
});

app.post("/v1/managers/embedded-apps-token", guard, (req, res) => {
  embeddedCalls += 1;
  embeddedToken = req.body.token;
  res.status(201).json({ message: { type: "object", description: "Created successfully" } });
});

app.get("/v1/managers/store/orders", guard, (_req, res) => {
  res.json({
    total_order_count: 2,
    orders: [
      { id: 1, code: "10001", order_status: { name: "New", code: "new" }, order_total_string: "250.00 SAR", customer: { name: "Sara" }, created_at: "2026-12-17 09:12:00" },
      { id: 2, code: "10002", order_status: { name: "Delivered", code: "delivered" }, order_total_string: "99.50 SAR", customer: { name: "Omar" }, created_at: "2026-12-16 18:40:00" },
    ],
  });
});

app.get("/v1/products/", guard, (req, res) => {
  const max = Number(req.query.quantity__lte ?? 5);
  const all = [
    { id: "p1", name: { ar: "قهوة عربية", en: "Arabic coffee" }, sku: "COF-1", quantity: 0, is_infinite: false },
    { id: "p2", name: { ar: "تمر سكري", en: "Sukkari dates" }, sku: "DAT-2", quantity: 3, is_infinite: false },
    { id: "p3", name: { ar: "هيل", en: "Cardamom" }, sku: "CAR-3", quantity: 12, is_infinite: false },
  ];
  res.json({ count: all.length, results: all.filter((p) => p.quantity <= max) });
});

// ---- test helpers (not part of Zid)
app.get("/_stub/embedded-url", (_req, res) => {
  res.json({ token: embeddedToken, embedded_calls: embeddedCalls });
});
/** Simulate an uninstall: every token of the store stops working. */
app.post("/_stub/uninstall", (_req, res) => {
  validAuth.clear();
  validRefresh.clear();
  embeddedToken = null;
  res.json({ ok: true });
});

// A mock merchant dashboard: frames the App URL with the current token, like Zid does.
app.get("/dashboard", (req, res) => {
  const appUrl = process.env.STUB_APP_URL ?? "http://localhost:3000";
  const lang = req.query.lang === "ar" ? "ar" : "en";
  const src = embeddedToken
    ? `${appUrl}/app?token=${encodeURIComponent(embeddedToken)}&language=${lang}`
    : `${appUrl}/app?language=${lang}`;
  res.send(`<!doctype html><html dir="${lang === "ar" ? "rtl" : "ltr"}"><head><meta charset="utf-8"><title>Mock Zid dashboard</title>
<style>body{margin:0;font-family:system-ui;display:grid;grid-template-columns:220px 1fr;height:100vh}
aside{background:#3b1e54;color:#fff;padding:18px}aside a{color:#d9c8f5;display:block;margin:10px 0}
iframe{border:0;width:100%;height:100%;background:#fff}</style></head>
<body><aside><b>zid · mock dashboard</b><a href="/dashboard?lang=${lang}">Apps › Stock Pulse (reopen)</a>
<a href="/dashboard?lang=${lang === "ar" ? "en" : "ar"}">Switch language</a><a href="${appUrl}/install">Install app</a></aside>
<iframe src="${src}" title="Stock Pulse"></iframe></body></html>`);
});

const PORT = Number(process.env.STUB_PORT ?? 4010);
app.listen(PORT, () => console.log(`stub Zid on http://localhost:${PORT}`));
