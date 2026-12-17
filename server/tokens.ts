// Embedded token lifecycle: one-time launch tokens, rotation, sessions, OAuth refresh.
//
// Concurrency rules (single process; see README "Before production"):
// - A launch token is claimed synchronously (one SQL UPDATE … WHERE current_hash = ?) before any
//   network call, so only one request can win it; parallel requests fall through to the grace path.
// - Rotation and OAuth refresh run under per-store locks, so one store never has two rotations or
//   two refreshes in flight (refresh tokens may be single-use).
// - Our record of the current token changes only after Zid accepted the new value.
import { config } from "./config.ts";
import { decrypt, encrypt, randomToken, sha256 } from "./crypto.ts";
import { type Install, installs, launches, sessions } from "./db.ts";
import { logger, setContext, withContext } from "./logger.ts";
import { type OAuthTokens, ZidError, getStore, refreshTokens, setEmbeddedToken } from "./zid.ts";

// ---------------------------------------------------------------- per-store locks

const locks = new Map<string, Promise<unknown>>();

/** Run fn after any earlier fn with the same key has finished. */
function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = locks.get(key) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(fn);
  const tail = run.catch(() => undefined);
  locks.set(key, tail);
  void tail.then(() => {
    if (locks.get(key) === tail) locks.delete(key);
  });
  return run;
}

// ---------------------------------------------------------------- OAuth tokens

export const sealOAuth = (t: OAuthTokens, storeId: string) => encrypt(JSON.stringify(t), storeId);
export const oauthExpiry = (t: OAuthTokens) => Date.now() + t.expires_in * 1000;

/**
 * The store's OAuth tokens, refreshed first when they expire within 5 minutes.
 * Single-flight per store: concurrent callers wait for one refresh and reuse its result.
 */
export function freshOAuth(storeId: string, force = false): Promise<OAuthTokens> {
  const install = installs.get(storeId);
  if (!install) return Promise.reject(new Error("store not installed"));
  if (!force && install.oauth_expires_at - Date.now() > 5 * 60_000) {
    return Promise.resolve(JSON.parse(decrypt(install.oauth_sealed, storeId)) as OAuthTokens);
  }
  const startedAt = Date.now();
  return withLock(`oauth:${storeId}`, async () => {
    const latest = installs.get(storeId); // re-read: another caller may have refreshed already
    if (!latest) throw new Error("store not installed");
    const current = JSON.parse(decrypt(latest.oauth_sealed, storeId)) as OAuthTokens;
    const refreshedMeanwhile = (latest.oauth_refreshed_at ?? 0) >= startedAt;
    if (refreshedMeanwhile || (!force && latest.oauth_expires_at - Date.now() > 5 * 60_000)) return current;
    const next = await refreshTokens(current.refresh_token);
    // RFC 6749 §6: a response without a new refresh token keeps the old one.
    const merged: OAuthTokens = { ...next, refresh_token: next.refresh_token || current.refresh_token };
    const saved = installs.saveOAuthIfUnchanged(storeId, latest.oauth_sealed, sealOAuth(merged, storeId), oauthExpiry(merged));
    logger.info("oauth.refreshed", { expires_in: merged.expires_in, refresh_token_rotated: !!next.refresh_token, saved });
    return merged;
  });
}

// ---------------------------------------------------------------- rotation

/**
 * Register a new embedded token with Zid and make it current. Call only after the old current
 * token was retired (claimed by a launch, or retired by the job or revoke-all).
 * On failure the store has no current token: launches still work with the previous token during
 * its grace, and the job retries every few minutes.
 */
function registerNewToken(storeId: string): Promise<boolean> {
  return withLock(`rotate:${storeId}`, async () => {
    if (installs.get(storeId)?.current_hash) return true; // already done by another caller
    const next = randomToken(32);
    try {
      await setEmbeddedToken(await freshOAuth(storeId), storeId, next);
    } catch (error) {
      logger.error("embedded_token.rotation_failed", { error });
      return false;
    }
    installs.setCurrent(storeId, sha256(next), Date.now());
    logger.info("embedded_token.rotated", { grace_seconds: config.previousTokenGraceSeconds });
    return true;
  });
}

const graceUntil = () => Date.now() + config.previousTokenGraceSeconds * 1000;

export type LaunchResult =
  | { ok: true; install: Install; outcome: "ok" | "grace"; rotated: boolean }
  | { ok: false };

/** Swap a launch token from the App URL for the store, rotating it so it works once. */
export async function redeemLaunchToken(token: string): Promise<LaunchResult> {
  if (!token || token.length > 1500) {
    logger.warn("launch.rejected", { reason: token ? "too_long" : "missing" });
    return { ok: false };
  }
  const hash = sha256(token);

  // Claim: atomic, before any await. Exactly one request moves this token from current to previous.
  const claimed = installs.claimCurrent(hash, graceUntil());
  if (claimed) {
    setContext({ storeId: claimed.store_id });
    logger.info("launch.accepted");
    const rotated = await registerNewToken(claimed.store_id);
    return { ok: true, install: claimed, outcome: "ok", rotated };
  }

  const previous = installs.byPreviousHash(hash, Date.now());
  if (previous) {
    setContext({ storeId: previous.store_id });
    logger.info("launch.grace");
    // A failed rotation left no current token: try again now.
    const rotated = previous.current_hash ? false : await registerNewToken(previous.store_id);
    return { ok: true, install: previous, outcome: "grace", rotated };
  }
  logger.warn("launch.rejected", { reason: "unknown_or_used_token" });
  return { ok: false };
}

/**
 * Retire the current token and register a new one.
 * keepGrace: the retired token keeps working briefly (scheduled rotation, a dashboard may still
 * show the cached URL). Without it the retired token stops at once (revoke-all).
 */
export async function rotateNow(storeId: string, keepGrace: boolean): Promise<boolean> {
  installs.retireCurrent(storeId, keepGrace ? graceUntil() : null);
  return registerNewToken(storeId);
}

// ---------------------------------------------------------------- sessions

export function createSession(storeId: string) {
  const id = randomToken(32);
  const now = Date.now();
  const expiresAt = now + config.sessionIdleMinutes * 60_000;
  sessions.create({
    id_hash: sha256(id),
    store_id: storeId,
    created_at: now,
    expires_at: expiresAt,
    absolute_until: now + config.sessionMaxHours * 3_600_000,
  });
  logger.info("session.created", { idle_minutes: config.sessionIdleMinutes, max_hours: config.sessionMaxHours });
  return { session: id, expiresAt };
}

// ---------------------------------------------------------------- background job

let jobRunning = false;

/**
 * Every few minutes: retry failed rotations; rotate tokens unused for SCHEDULED_ROTATION_HOURS
 * (so a leaked, never-used token does not live long); purge expired sessions and old launch rows.
 */
export async function maintenanceJob() {
  if (jobRunning) return; // never overlap
  jobRunning = true;
  try {
    await withContext({ source: "job.maintenance" }, async () => {
      const due = installs.dueForRotation(Date.now() - config.scheduledRotationHours * 3_600_000);
      let ok = 0;
      for (const install of due) {
        const done = await withContext({ storeId: install.store_id }, () =>
          install.current_hash ? rotateNow(install.store_id, true) : registerNewToken(install.store_id),
        );
        if (done) ok += 1;
      }
      // Refresh tokens expire after a year (access tokens after three): refresh on a schedule.
      const refreshDue = installs.dueForRefresh(Date.now() - config.oauthRefreshEveryDays * 86_400_000);
      let refreshed = 0;
      for (const { store_id } of refreshDue) {
        try {
          await withContext({ storeId: store_id }, () => freshOAuth(store_id, true));
          refreshed += 1;
        } catch (error) {
          // Do not retry every few minutes: try again after the next refresh interval.
          installs.markRefreshAttempt(store_id, Date.now());
          const rejected = error instanceof ZidError && error.status >= 400 && error.status < 500;
          logger.error(rejected ? "oauth.refresh_rejected_needs_reinstall" : "oauth.scheduled_refresh_failed", { store_id, error });
        }
      }
      // Uninstall events arrive before Zid has revoked the tokens: confirm removals here.
      const pending = installs.pendingRemoval();
      for (const install of pending) await withContext({ storeId: install.store_id }, () => confirmRemoval(install.store_id, "recheck"));
      const purged = Number(sessions.purgeExpired(Date.now()).changes);
      const launchRows = Number(launches.purgeOlderThan(Date.now() - config.launchLogDays * 86_400_000).changes);
      if (due.length || refreshDue.length || pending.length || purged || launchRows)
        logger.info("job.maintenance.done", {
          rotation_candidates: due.length, rotated: ok, refresh_candidates: refreshDue.length, refreshed,
          removal_rechecks: pending.length,
          sessions_purged: purged, launch_rows_purged: launchRows,
        });
    });
  } finally {
    jobRunning = false;
  }
}

// ---------------------------------------------------------------- uninstall confirmation

const REMOVAL_RECHECK_WINDOW_MS = 30 * 60_000;

/**
 * Delete a store only when Zid confirms the app is gone. Zid sends the uninstall event before it
 * revokes the store's tokens, so the first check can still succeed: the store is then marked and
 * re-checked by the maintenance job. Uninstall answers 401/403 once the tokens are revoked. If the
 * tokens keep working for 30 minutes (for example the merchant reinstalled), the mark is cleared.
 * A forged event (someone who learned the header secret) can therefore never wipe a working store.
 */
export async function confirmRemoval(storeId: string, reason: string) {
  const install = installs.get(storeId);
  if (!install) {
    logger.info("removal.already_removed", { reason });
    return;
  }
  try {
    await getStore(JSON.parse(decrypt(install.oauth_sealed, storeId)) as OAuthTokens);
    const since = install.pending_removal_at;
    if (since && Date.now() - since > REMOVAL_RECHECK_WINDOW_MS) {
      installs.clearPendingRemoval(storeId);
      logger.warn("removal.cancelled", { reason, detail: "tokens still valid after 30 minutes" });
    } else {
      installs.markPendingRemoval(storeId, Date.now());
      logger.info("removal.pending_recheck", { reason });
    }
  } catch (error) {
    if (error instanceof ZidError && (error.status === 401 || error.status === 403)) {
      installs.remove(storeId);
      logger.warn("removal.done", { reason, confirmed_by: `zid_${error.status}` });
    } else {
      installs.markPendingRemoval(storeId, Date.now());
      logger.error("removal.check_failed", { reason, error });
    }
  }
}
