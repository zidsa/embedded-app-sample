import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { config } from "./config.ts";

/** 32 random bytes, URL-safe: used for embedded tokens, sessions, OAuth state and PKCE verifiers. */
export const randomToken = (bytes = 32) => randomBytes(bytes).toString("base64url");

/** Only hashes of embedded tokens and session ids are stored. */
export const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

/** PKCE S256 challenge (RFC 7636 §4.2). */
export const pkceChallenge = (verifier: string) => createHash("sha256").update(verifier).digest("base64url");

export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export const sign = (value: string) => createHmac("sha256", config.stateSecret).update(value).digest("base64url");

const VERSION = "v1";

/**
 * AES-256-GCM for the store's OAuth tokens at rest. The store id is bound as additional data, so
 * a sealed value copied to another store's row does not decrypt.
 */
export function encrypt(plain: string, storeId: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", config.encryptionKey, iv, { authTagLength: 16 });
  cipher.setAAD(Buffer.from(storeId));
  const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return [VERSION, ...[iv, cipher.getAuthTag(), body].map((b) => b.toString("base64url"))].join(".");
}

export function decrypt(sealed: string, storeId: string): string {
  const parts = sealed.split(".");
  const versioned = parts[0] === VERSION;
  const [iv, tag, body] = (versioned ? parts.slice(1) : parts).map((p) => Buffer.from(p, "base64url"));
  const decipher = createDecipheriv("aes-256-gcm", config.encryptionKey, iv, { authTagLength: 16 });
  if (versioned) decipher.setAAD(Buffer.from(storeId)); // values sealed before v1 had no AAD
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8");
}
