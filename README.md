# Zid embedded app sample

A complete, tested sample of a **Zid embedded app**: an app that installs on many Zid stores
through OAuth and opens inside the Zid merchant dashboard. Use it to see every step working end to
end, and as a reference when you build your own.

It follows the recommendations in Zid's developer docs: [Embedded apps](https://docs.zid.sa/embedded-apps-2168216m0),
[Authorization](https://docs.zid.sa/authorization) and the *Build a secure embedded app* guide.

**What the merchant sees:** "Stock Pulse", a small dashboard of low-stock products and recent orders,
in Arabic and English, with a Security tab that shows how the current launch was verified.

> This is a sample, not an official package. It is written to be read and copied, and runs as a
> single instance. See [Before production](#before-production).

## What it shows

| Area | How the sample does it |
|---|---|
| OAuth install | Authorization code flow with `state` and PKCE (S256), code exchanged once on the server, redirect back into the dashboard |
| Opening the app | The `token` Zid adds to your App URL is used once: exchanged for a session, then replaced at Zid |
| Sessions | Random Bearer sessions, 15 minutes idle, 8 hours maximum, renewed only while the merchant is active |
| Many stores | Every record keyed and queried by store id; the store always comes from the session |
| Concurrency | Atomic launch claims, per-store locks for token rotation and OAuth refresh |
| OAuth refresh | Scheduled every 30 days (refresh tokens last 1 year and work once) |
| Uninstall | App events checked (secret header, app id); data deleted only once Zid confirms the tokens are revoked, re-checked because the event can arrive first |
| Storage | Only hashes of tokens and sessions; OAuth tokens encrypted with AES-256-GCM |
| Headers | `frame-ancestors` limited to the Zid dashboard, `Referrer-Policy: no-referrer`, strict CSP, `no-store` |
| Logs | Structured JSON from server and browser, secrets redacted |
| Tests | 15 end-to-end tests against a local fake Zid, run in CI |

## How it works

```mermaid
sequenceDiagram
    autonumber
    participant M as Merchant browser
    participant Z as Zid
    participant S as This app (server)
    participant P as This app (page in the iframe)
    M->>S: Install: GET /install
    S-->>M: Redirect to Zid authorize with state and PKCE
    M->>Z: Approve scopes
    Z-->>M: Redirect to /oauth/callback with code and state
    M->>S: GET /oauth/callback
    S->>Z: Exchange code, read store, register embedded token T1
    S-->>M: Redirect into the Zid dashboard
    M->>Z: Open the app
    Z-->>P: Load App URL with token T1 in an iframe
    P->>S: POST /api/session with T1
    S->>Z: Register new token T2 (T1 kept 5 minutes on this server)
    S-->>P: Session
    P->>S: API calls with Authorization Bearer session
    S->>Z: Merchant API calls with the store's OAuth tokens
```

| Path | What it is |
|---|---|
| `server/index.ts` | Routes: install, callback, embedded page, API, app events, headers |
| `server/tokens.ts` | Launch-token claim and rotation, sessions, OAuth refresh, locks, maintenance job |
| `server/zid.ts` | Zid OAuth and Merchant API client |
| `server/db.ts` | SQLite schema and queries (`node:sqlite`) |
| `server/crypto.ts` | Random tokens, hashing, PKCE, AES-256-GCM |
| `server/logger.ts` | Structured logs with redaction |
| `web/src/` | React page shown in the iframe |
| `scripts/stub-zid.ts` | A fake Zid for local runs and tests, with a mock dashboard |
| `tests/e2e.test.ts` | End-to-end tests |

## Requirements

- Node.js 22.13 or later (uses the built-in `node:sqlite`)
- A Zid partner account with an app and a development store
- An `https` tunnel to your machine, for example [ngrok](https://ngrok.com)

## Run it locally without Zid

```bash
npm install
npm run init-env        # creates .env with generated secrets and local placeholder credentials
npm run build
npm run local           # fake Zid on http://localhost:4010 and this app on http://localhost:3000
```

Open `http://localhost:3000/install`, then `http://localhost:4010/dashboard`. Use **Apps › Stock Pulse
(reopen)** in the mock dashboard to see a new token on every launch.

## Run it with your Zid app

1. Start a tunnel, for example `ngrok http 3000`, and copy its `https` address.
2. Create `.env` with `npm run init-env` (if you have not yet), then set `APP_BASE_URL` to that
   address, and `ZID_CLIENT_ID` and `ZID_CLIENT_SECRET` from your app's **General settings › API keys**.
3. Set `ZID_APP_ID` to your App Market ID, the number in your app's dashboard address
   `…/apps/<app_id>/embedded`. It is not the client ID.
4. In the Partner Dashboard, configure your app:

   | Field | Value |
   |---|---|
   | App URL | `<APP_BASE_URL>/app` |
   | Redirection URL | `<APP_BASE_URL>/install` |
   | Callback URL | `<APP_BASE_URL>/oauth/callback` |
   | Scopes | `embedded_apps_tokens_write`, `third_store_details_read`, `third_order_read`, `third_product_read` |
   | General settings | **Run this app embedded inside the dashboard**: on |
   | Webhooks › App events | `uninstall` → `<APP_BASE_URL>/webhooks/app-events?event=uninstall` and `refunded` → `<APP_BASE_URL>/webhooks/app-events?event=refunded`, each with the header `X-Webhook-Secret: <WEBHOOK_SECRET>` |

5. `npm run build && npm start`, then install the app on your development store.

Tunnel inspectors (such as ngrok's on `localhost:4040`) record full URLs, launch tokens included:
use development stores only. On ngrok's free plan, open your tunnel address once in the browser you
test with and choose **Visit Site**.

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `APP_BASE_URL` | required | Public `https` address of this app |
| `ZID_CLIENT_ID`, `ZID_CLIENT_SECRET` | required | Your app's OAuth credentials |
| `ZID_APP_ID` | empty | App Market ID. Required with a real Zid app: sends the merchant into the dashboard after install and is checked on app events |
| `PORT` | `3000` | Port of this app |
| `STUB_PORT` | `4010` | Port of the fake Zid (`npm run local`) |
| `ZID_OAUTH_BASE_URL`, `ZID_API_BASE_URL`, `ZID_DASHBOARD_URL` | Zid production | Override only for testing |
| `DATABASE_PATH` | `data/app.db` | SQLite file |
| `APP_ENCRYPTION_KEY` | required | 32 bytes, base64: encrypts OAuth tokens at rest |
| `STATE_SECRET` | required | Signs the OAuth state cookie |
| `WEBHOOK_SECRET` | required | Value of the `X-Webhook-Secret` header on app events |
| `FRAME_ANCESTORS` | `https://dashboard.zid.sa` | Origins allowed to frame the embedded page |
| `USE_PKCE` | `true` | Send a PKCE S256 challenge |
| `PREVIOUS_TOKEN_GRACE_SECONDS` | `300` | How long a replaced launch token keeps working (the dashboard can reuse its URL for a few minutes) |
| `SESSION_IDLE_MINUTES`, `SESSION_MAX_HOURS` | `15`, `8` | Session lifetime |
| `OAUTH_REFRESH_EVERY_DAYS` | `30` | Scheduled OAuth refresh |
| `MAINTENANCE_EVERY_MINUTES` | `5` | Background job: failed rotations, refresh, uninstall re-checks, purges |
| `LAUNCH_LOG_DAYS` | `30` | How long launch records are kept |
| `SCHEDULED_ROTATION_HOURS` | `24` | Rotate embedded tokens unused for this long |
| `TRUST_PROXY` | `loopback` | Express `trust proxy`: which hops may set `X-Forwarded-For` |
| `REQUIRE_IFRAME` | `true` | Refuse the embedded page when opened in a normal tab |
| `LOG_LEVEL`, `LOG_DIR`, `LOG_RETENTION_DAYS` | `info`, `logs`, `14` | Logging |

## Tests

```bash
npm test
```

Builds the page, starts the fake Zid and the app, and checks:
- `state` and PKCE, a tampered verifier, and a callback with no `state`;
- 10 parallel launches with one token (exactly one claim, one rotation at Zid) and the grace period;
- framing headers and `no-store`;
- a single OAuth refresh for parallel requests (refresh tokens work once);
- "end every session";
- app event checks, and removal only after Zid revokes the tokens (re-checked by the background job);
- that no secret reaches the logs.

## Logs

```bash
npm run logs                      # follow today's log, readable
npm run logs -- --level warn      # warnings and errors
npm run logs -- --source spa      # from the merchant's browser
npm run logs -- --store <id>      # one store
```

Embedded tokens, sessions, OAuth codes and tokens, the client secret, cookies and merchant contact
details are never logged.

## Before production

This sample keeps everything in one process. Before you run something like it for real merchants:

- **Several instances:** move from SQLite to a shared database, use row locks or a distributed lock
  per store for rotation and refresh, a shared rate-limit store, and run the maintenance job once.
- **Secrets:** keep `ZID_CLIENT_SECRET`, `APP_ENCRYPTION_KEY`, `STATE_SECRET` and `WEBHOOK_SECRET`
  in a secrets manager, and plan key rotation.
- **Data:** decide what you keep after uninstall, as your privacy policy says.
- **Sensitive actions:** the launch token identifies the store, not the team member. Add your own
  confirmation or sign-in where it matters.

## License

[MIT](LICENSE)
