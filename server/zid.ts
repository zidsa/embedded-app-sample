// Zid OAuth server and the Merchant API calls this app needs.
import { config, redirectUri } from "./config.ts";
import { logger } from "./logger.ts";

export interface OAuthTokens {
  authorization: string; // goes in Authorization: Bearer ...
  access_token: string; // goes in X-Manager-Token
  refresh_token: string;
  expires_in: number; // seconds
}

export class ZidError extends Error {
  constructor(public status: number, public body: string, where: string) {
    super(`Zid ${where} answered ${status}`);
  }
}

/** Zid did not answer (timeout, DNS, connection reset): not a bug in this app. */
export class ZidUnreachableError extends Error {
  constructor(where: string, cause: unknown) {
    super(`Zid ${where} unreachable: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = "ZidUnreachableError";
  }
}

async function fetchZid(url: string, init: RequestInit, where: string): Promise<Response> {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(15_000) });
  } catch (error) {
    throw new ZidUnreachableError(where, error);
  }
}

/** Authorization request (RFC 6749 §4.1.1) with state and, when enabled, PKCE S256 (RFC 7636). */
export function authorizeUrl(state: string, codeChallenge?: string): string {
  const q = new URLSearchParams({
    client_id: config.clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    state,
  });
  if (codeChallenge) {
    q.set("code_challenge", codeChallenge);
    q.set("code_challenge_method", "S256");
  }
  return `${config.oauthBaseUrl}/oauth/authorize?${q}`;
}

async function tokenRequest(grant: Record<string, string>): Promise<OAuthTokens> {
  const started = Date.now();
  const res = await fetchZid(
    `${config.oauthBaseUrl}/oauth/token`,
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({
        client_id: config.clientId,
        client_secret: config.clientSecret,
        redirect_uri: redirectUri,
        ...grant,
      }),
    },
    "token endpoint",
  );
  const text = await res.text();
  const fields = { grant_type: grant.grant_type, status: res.status, duration_ms: Date.now() - started };
  if (!res.ok) {
    logger.error("zid.oauth_token.failed", { ...fields, response: text.slice(0, 500) });
    throw new ZidError(res.status, text, "token endpoint");
  }
  let json: Record<string, unknown>;
  try {
    json = JSON.parse(text);
  } catch {
    throw new ZidError(res.status, "token response is not JSON", "token endpoint");
  }
  // Validate before anything is saved: a bad response must never replace working tokens.
  const expiresIn = Number(json.expires_in);
  const ok =
    typeof json.authorization === "string" && json.authorization.length > 0 &&
    typeof json.access_token === "string" && json.access_token.length > 0 &&
    Number.isFinite(expiresIn) && expiresIn > 0;
  if (!ok) {
    logger.error("zid.oauth_token.invalid_response", { ...fields, keys: Object.keys(json) });
    throw new ZidError(res.status, "token response is missing fields", "token endpoint");
  }
  logger.info("zid.oauth_token.ok", { ...fields, expires_in: expiresIn, has_refresh_token: typeof json.refresh_token === "string" });
  return {
    authorization: json.authorization as string,
    access_token: json.access_token as string,
    refresh_token: typeof json.refresh_token === "string" ? json.refresh_token : "",
    expires_in: expiresIn,
  };
}

export const exchangeCode = (code: string, codeVerifier?: string) =>
  tokenRequest({ grant_type: "authorization_code", code, ...(codeVerifier ? { code_verifier: codeVerifier } : {}) });
export const refreshTokens = (refreshToken: string) =>
  tokenRequest({ grant_type: "refresh_token", refresh_token: refreshToken });

/** The five headers that work on every Merchant API endpoint. */
function headers(t: OAuthTokens, storeId?: string, language = "en"): Record<string, string> {
  const h: Record<string, string> = {
    Authorization: `Bearer ${t.authorization}`,
    "X-Manager-Token": t.access_token,
    Role: "Manager",
    "Accept-Language": language,
    Accept: "application/json",
  };
  if (storeId) h["Store-Id"] = storeId;
  return h;
}

async function call(method: string, path: string, t: OAuthTokens, storeId?: string, body?: unknown, language?: string) {
  const started = Date.now();
  let res: Response;
  try {
    res = await fetchZid(
      `${config.apiBaseUrl}${path}`,
      {
        method,
        headers: { ...headers(t, storeId, language), ...(body ? { "Content-Type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      },
      `${method} ${path.split("?")[0]}`,
    );
  } catch (error) {
    logger.error("zid.api.network_error", { method, path, duration_ms: Date.now() - started, error });
    throw error;
  }
  const text = await res.text();
  const fields = {
    method,
    path,
    status: res.status,
    duration_ms: Date.now() - started,
    rate_limit_remaining: res.headers.get("x-ratelimit-remaining") ?? undefined,
    zid_request_id: res.headers.get("x-request-id") ?? undefined,
  };
  if (!res.ok) {
    logger.warn("zid.api.failed", { ...fields, response: text.slice(0, 500) });
    throw new ZidError(res.status, text.slice(0, 500), `${method} ${path.split("?")[0]}`);
  }
  logger.info("zid.api.ok", { ...fields, bytes: text.length });
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    throw new ZidError(res.status, "response is not JSON", `${method} ${path.split("?")[0]}`);
  }
}

export async function getStore(t: OAuthTokens) {
  const json = await call("GET", "/v1/managers/account/store", t);
  return json.store as { id: number | string; title?: string; url?: string; [k: string]: unknown };
}

/** Set embedded app token: Zid adds this value to the App URL as ?token=. */
export const setEmbeddedToken = (t: OAuthTokens, storeId: string, token: string) =>
  call("POST", "/v1/managers/embedded-apps-token", t, storeId, { token });

export const listOrders = (t: OAuthTokens, storeId: string, language: string) =>
  call("GET", "/v1/managers/store/orders?page=1&per_page=10", t, storeId, undefined, language);

export const listLowStockProducts = (t: OAuthTokens, storeId: string, threshold: number, language: string) =>
  call("GET", `/v1/products/?page_size=20&quantity__lte=${threshold}&ordering=quantity`, t, storeId, undefined, language);
