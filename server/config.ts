// All settings come from the environment (.env, loaded with `tsx --env-file`).

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing environment variable ${name} (see .env.example)`);
  return value;
}

const baseUrl = required("APP_BASE_URL").replace(/\/+$/, "");
const encryptionKey = Buffer.from(required("APP_ENCRYPTION_KEY"), "base64");
if (encryptionKey.length !== 32) throw new Error("APP_ENCRYPTION_KEY must be 32 bytes, base64 (npm run keygen)");

export const config = {
  port: Number(process.env.PORT ?? 3000),
  baseUrl,
  isHttps: baseUrl.startsWith("https://"),
  // Zid app credentials (Partner Dashboard > your app)
  clientId: required("ZID_CLIENT_ID"),
  clientSecret: required("ZID_CLIENT_SECRET"),
  // The app's id in the App Market (the number in .../apps/<id>), optional.
  // When set, the merchant is sent back into the dashboard after install.
  appId: process.env.ZID_APP_ID || null,
  oauthBaseUrl: (process.env.ZID_OAUTH_BASE_URL ?? "https://oauth.zid.sa").replace(/\/+$/, ""),
  apiBaseUrl: (process.env.ZID_API_BASE_URL ?? "https://api.zid.sa").replace(/\/+$/, ""),
  dashboardUrl: (process.env.ZID_DASHBOARD_URL ?? "https://dashboard.zid.sa").replace(/\/+$/, ""),
  // Origins allowed to frame the embedded page (CSP frame-ancestors)
  frameAncestors: (process.env.FRAME_ANCESTORS ?? "https://dashboard.zid.sa").trim(),
  // Secrets
  encryptionKey,
  stateSecret: required("STATE_SECRET"),
  webhookSecret: required("WEBHOOK_SECRET"),
  // Launch and session policy
  requireIframe: (process.env.REQUIRE_IFRAME ?? "true") === "true",
  // The dashboard caches the app URL for 3 minutes, so a reopen within that time reuses the
  // previous token: the grace must be longer than that.
  previousTokenGraceSeconds: Number(process.env.PREVIOUS_TOKEN_GRACE_SECONDS ?? 300),
  sessionIdleMinutes: Number(process.env.SESSION_IDLE_MINUTES ?? 15),
  sessionMaxHours: Number(process.env.SESSION_MAX_HOURS ?? 8),
  scheduledRotationHours: Number(process.env.SCHEDULED_ROTATION_HOURS ?? 24),
  // Zid refresh tokens live 1 year and are single-use; access tokens live 3 years.
  oauthRefreshEveryDays: Number(process.env.OAUTH_REFRESH_EVERY_DAYS ?? 30),
  maintenanceEveryMinutes: Number(process.env.MAINTENANCE_EVERY_MINUTES ?? 5),
  launchLogDays: Number(process.env.LAUNCH_LOG_DAYS ?? 30),
  // PKCE (RFC 7636, S256) on the authorization request; Zid supports it for confidential clients.
  usePkce: (process.env.USE_PKCE ?? "true") === "true",
  // Express "trust proxy": which hops may set X-Forwarded-For. ngrok's agent connects from loopback.
  trustProxy: process.env.TRUST_PROXY ?? "loopback",
  databasePath: process.env.DATABASE_PATH ?? "data/app.db",
};

export const redirectUri = `${config.baseUrl}/oauth/callback`;
