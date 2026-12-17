import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { config } from "./config.ts";

mkdirSync(dirname(config.databasePath), { recursive: true, mode: 0o700 });
export const db = new DatabaseSync(config.databasePath);

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA busy_timeout = 5000;
  CREATE TABLE IF NOT EXISTS installs (
    store_id             TEXT PRIMARY KEY,
    store_name           TEXT NOT NULL DEFAULT '',
    store_url            TEXT NOT NULL DEFAULT '',
    oauth_sealed         TEXT NOT NULL,          -- AES-256-GCM (AAD = store_id): authorization, access_token, refresh_token
    oauth_expires_at     INTEGER NOT NULL,       -- access token expiry, epoch ms
    oauth_refreshed_at   INTEGER,                -- when the refresh token was issued (it expires before the access token)
    current_hash         TEXT,                   -- sha256 of the embedded token Zid holds now; NULL while a rotation is pending
    previous_hash        TEXT,                   -- the one before, accepted during the grace period
    previous_valid_until INTEGER,
    token_registered_at  INTEGER,
    low_stock_threshold  INTEGER NOT NULL DEFAULT 5,
    pending_removal_at   INTEGER,                -- uninstall event received, removal not yet confirmed by Zid
    installed_at         INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS installs_current ON installs(current_hash);
  CREATE INDEX IF NOT EXISTS installs_previous ON installs(previous_hash);

  CREATE TABLE IF NOT EXISTS sessions (
    id_hash        TEXT PRIMARY KEY,            -- sha256 of the session id
    store_id       TEXT NOT NULL,
    created_at     INTEGER NOT NULL,
    expires_at     INTEGER NOT NULL,            -- idle expiry, extended on renew
    absolute_until INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS sessions_store ON sessions(store_id);

  CREATE TABLE IF NOT EXISTS launches (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    store_id   TEXT,
    at         INTEGER NOT NULL,
    outcome    TEXT NOT NULL,                   -- ok | grace | rejected
    ip         TEXT,                            -- kept only for accepted launches
    user_agent TEXT
  );
`);

// Migration for databases created before oauth_refreshed_at existed.
const columns = db.prepare("PRAGMA table_info(installs)").all() as { name: string }[];
if (!columns.some((c) => c.name === "oauth_refreshed_at")) {
  db.exec("ALTER TABLE installs ADD COLUMN oauth_refreshed_at INTEGER");
  db.exec("UPDATE installs SET oauth_refreshed_at = installed_at");
}
if (!columns.some((c) => c.name === "pending_removal_at")) {
  db.exec("ALTER TABLE installs ADD COLUMN pending_removal_at INTEGER");
}

// Only this user may read the database (tokens are encrypted, but hashes and IPs are not).
for (const suffix of ["", "-wal", "-shm"]) {
  const file = config.databasePath + suffix;
  if (existsSync(file)) chmodSync(file, 0o600);
}

export interface Install {
  store_id: string;
  store_name: string;
  store_url: string;
  oauth_sealed: string;
  oauth_expires_at: number;
  oauth_refreshed_at: number | null;
  current_hash: string | null;
  previous_hash: string | null;
  previous_valid_until: number | null;
  token_registered_at: number | null;
  low_stock_threshold: number;
  pending_removal_at: number | null;
  installed_at: number;
}

export const installs = {
  get: (storeId: string) =>
    db.prepare("SELECT * FROM installs WHERE store_id = ?").get(storeId) as Install | undefined,
  byPreviousHash: (hash: string, now: number) =>
    db
      .prepare("SELECT * FROM installs WHERE previous_hash = ? AND previous_valid_until > ?")
      .get(hash, now) as Install | undefined,

  /** New install or reinstall: a clean record with the first token as current. */
  upsert(i: {
    store_id: string;
    store_name: string;
    store_url: string;
    oauth_sealed: string;
    oauth_expires_at: number;
    current_hash: string;
    now: number;
  }) {
    db.prepare(
      `INSERT INTO installs (store_id, store_name, store_url, oauth_sealed, oauth_expires_at, oauth_refreshed_at,
         current_hash, token_registered_at, installed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(store_id) DO UPDATE SET store_name = excluded.store_name, store_url = excluded.store_url,
         oauth_sealed = excluded.oauth_sealed, oauth_expires_at = excluded.oauth_expires_at,
         oauth_refreshed_at = excluded.oauth_refreshed_at, current_hash = excluded.current_hash,
         previous_hash = NULL, previous_valid_until = NULL, pending_removal_at = NULL,
         token_registered_at = excluded.token_registered_at, installed_at = excluded.installed_at`,
    ).run(i.store_id, i.store_name, i.store_url, i.oauth_sealed, i.oauth_expires_at, i.now, i.current_hash, i.now, i.now);
  },

  /** Compare-and-swap: save refreshed tokens only if nobody replaced them meanwhile. */
  saveOAuthIfUnchanged: (storeId: string, oldSealed: string, sealed: string, expiresAt: number) =>
    Number(
      db
        .prepare(
          "UPDATE installs SET oauth_sealed = ?, oauth_expires_at = ?, oauth_refreshed_at = ? WHERE store_id = ? AND oauth_sealed = ?",
        )
        .run(sealed, expiresAt, Date.now(), storeId, oldSealed).changes,
    ) === 1,

  /**
   * Atomic claim of a launch token: the one request that matches it moves it to previous (with a
   * grace period) and leaves current empty until the new token is registered. Runs synchronously,
   * so in one process no two requests can both win.
   */
  claimCurrent: (hash: string, graceUntil: number) =>
    db
      .prepare(
        `UPDATE installs SET previous_hash = current_hash, previous_valid_until = ?, current_hash = NULL
         WHERE current_hash = ? RETURNING *`,
      )
      .get(graceUntil, hash) as Install | undefined,

  /** Retire the current token outside a launch. graceUntil null = it stops working now. */
  retireCurrent: (storeId: string, graceUntil: number | null) =>
    db
      .prepare(
        `UPDATE installs SET
           previous_hash = CASE WHEN ? IS NULL THEN NULL ELSE COALESCE(current_hash, previous_hash) END,
           previous_valid_until = ?, current_hash = NULL
         WHERE store_id = ?`,
      )
      .run(graceUntil, graceUntil, storeId),

  /** Called only after Zid accepted the new token. */
  setCurrent: (storeId: string, hash: string, now: number) =>
    db.prepare("UPDATE installs SET current_hash = ?, token_registered_at = ? WHERE store_id = ?").run(hash, now, storeId),

  setThreshold: (storeId: string, value: number) =>
    db.prepare("UPDATE installs SET low_stock_threshold = ? WHERE store_id = ?").run(value, storeId),

  /** A failed rotation (no current token), or a token not replaced for a while. */
  dueForRotation: (registeredBefore: number) =>
    db
      .prepare("SELECT * FROM installs WHERE current_hash IS NULL OR token_registered_at IS NULL OR token_registered_at < ?")
      .all(registeredBefore) as unknown as Install[],

  /** Refresh tokens expire after a year: refresh well before that. */
  dueForRefresh: (refreshedBefore: number) =>
    db
      .prepare("SELECT store_id FROM installs WHERE oauth_refreshed_at IS NULL OR oauth_refreshed_at < ?")
      .all(refreshedBefore) as unknown as { store_id: string }[],

  /** Uninstall event received but Zid still accepts the tokens: re-check later. */
  markPendingRemoval: (storeId: string, now: number) =>
    db.prepare("UPDATE installs SET pending_removal_at = COALESCE(pending_removal_at, ?) WHERE store_id = ?").run(now, storeId),
  clearPendingRemoval: (storeId: string) =>
    db.prepare("UPDATE installs SET pending_removal_at = NULL WHERE store_id = ?").run(storeId),
  pendingRemoval: () =>
    db.prepare("SELECT * FROM installs WHERE pending_removal_at IS NOT NULL").all() as unknown as Install[],
  /** Record a refresh attempt that Zid refused, so the job does not retry it every few minutes. */
  markRefreshAttempt: (storeId: string, now: number) =>
    db.prepare("UPDATE installs SET oauth_refreshed_at = ? WHERE store_id = ?").run(now, storeId),

  remove: (storeId: string) => {
    db.prepare("DELETE FROM sessions WHERE store_id = ?").run(storeId);
    db.prepare("DELETE FROM launches WHERE store_id = ?").run(storeId);
    db.prepare("DELETE FROM installs WHERE store_id = ?").run(storeId);
  },
};

export interface Session {
  id_hash: string;
  store_id: string;
  created_at: number;
  expires_at: number;
  absolute_until: number;
}

export const sessions = {
  create: (s: Session) =>
    db.prepare("INSERT INTO sessions VALUES (?, ?, ?, ?, ?)").run(s.id_hash, s.store_id, s.created_at, s.expires_at, s.absolute_until),
  get: (idHash: string, now: number) =>
    db.prepare("SELECT * FROM sessions WHERE id_hash = ? AND expires_at > ? AND absolute_until > ?").get(idHash, now, now) as
      | Session
      | undefined,
  touch: (idHash: string, expiresAt: number) =>
    db.prepare("UPDATE sessions SET expires_at = ? WHERE id_hash = ?").run(expiresAt, idHash),
  endAllForStore: (storeId: string) => db.prepare("DELETE FROM sessions WHERE store_id = ?").run(storeId),
  purgeExpired: (now: number) => db.prepare("DELETE FROM sessions WHERE expires_at <= ? OR absolute_until <= ?").run(now, now),
  countForStore: (storeId: string, now: number) =>
    (db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE store_id = ? AND expires_at > ?").get(storeId, now) as { n: number }).n,
};

export const launches = {
  log: (storeId: string | null, outcome: string, ip: string | undefined, ua: string | undefined) =>
    db.prepare("INSERT INTO launches (store_id, at, outcome, ip, user_agent) VALUES (?, ?, ?, ?, ?)").run(
      storeId, Date.now(), outcome, storeId ? (ip ?? null) : null, storeId ? (ua ?? "").slice(0, 300) : null),
  recent: (storeId: string, limit = 10) =>
    db.prepare("SELECT at, outcome, ip, user_agent FROM launches WHERE store_id = ? ORDER BY id DESC LIMIT ?").all(storeId, limit),
  purgeOlderThan: (before: number) => db.prepare("DELETE FROM launches WHERE at < ?").run(before),
};
