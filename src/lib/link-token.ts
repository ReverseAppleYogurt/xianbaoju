/**
 * Opaque outbound link token.
 *
 * Wire format (all text segments are ASCII):
 *   token   = payload + "." + sig
 *   payload = base64url(UTF-8 targetUrl) + "." + expiresAt.toString(36)
 *   sig     = base64url(HMAC-SHA256(key, payload))
 *
 * The key comes only from process.env.LINK_TOKEN_SECRET. If it is missing, a
 * random 32-byte key is generated once per process and kept on globalThis;
 * tokens made with that fallback cannot survive a restart. No hardcoded key.
 *
 * Signing is deterministic for the same URL, key and expiresAt so tests and
 * caches can rely on byte-identical output. Verification never throws.
 */

import crypto from "node:crypto";

const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_TARGET_URL_LEN = 4096;
const MAX_TOKEN_LEN = 8192;
const B64URL_RE = /^[A-Za-z0-9_-]+$/;
const EXP_RE = /^[0-9a-z]+$/;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

type GlobalWithFallback = typeof globalThis & {
  __xianbaojuLinkTokenFallbackKey?: Buffer;
  __xianbaojuLinkTokenFallbackWarned?: boolean;
};

const g = globalThis as GlobalWithFallback;

export type LinkTokenOptions = {
  /** Lifetime in ms, used when expiresAt is not supplied. Defaults to 24h. */
  ttlMs?: number;
  /** Base time in ms for ttlMs. Defaults to Date.now(). */
  now?: number;
  /** Absolute expiry in ms; takes precedence over now + ttlMs. */
  expiresAt?: number;
};

function getKey(): Buffer {
  const secret = process.env.LINK_TOKEN_SECRET;
  if (secret) return Buffer.from(secret, "utf8");

  let fallback = g.__xianbaojuLinkTokenFallbackKey;
  if (!fallback) {
    fallback = crypto.randomBytes(32);
    g.__xianbaojuLinkTokenFallbackKey = fallback;
    if (!g.__xianbaojuLinkTokenFallbackWarned) {
      g.__xianbaojuLinkTokenFallbackWarned = true;
      console.warn(
        "[link-token] LINK_TOKEN_SECRET is not set; using a process-local random fallback key. " +
          "Tokens signed with it will stop working after a restart."
      );
    }
  }
  return fallback;
}

function sign(payload: string): Buffer {
  return crypto.createHmac("sha256", getKey()).update(payload, "utf8").digest();
}

/** Create an opaque token for targetUrl. Throws only on invalid signer input. */
export function signLinkToken(targetUrl: string, opts: LinkTokenOptions = {}): string {
  if (typeof targetUrl !== "string" || !targetUrl || targetUrl.length > MAX_TARGET_URL_LEN) {
    throw new TypeError("link token target must be a non-empty URL within 4096 chars");
  }

  const now = opts.now ?? Date.now();
  if (!Number.isSafeInteger(now)) throw new TypeError("link token now must be a safe integer");

  const ttlMs = opts.ttlMs ?? DEFAULT_TTL_MS;
  if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) {
    throw new TypeError("link token ttlMs must be a positive safe integer");
  }

  const expiresAt = opts.expiresAt ?? now + ttlMs;
  if (!Number.isSafeInteger(expiresAt) || expiresAt < 0) {
    throw new TypeError("link token expiresAt must be a non-negative safe integer");
  }

  const urlPart = Buffer.from(targetUrl, "utf8").toString("base64url");
  const expPart = expiresAt.toString(36);
  const payload = `${urlPart}.${expPart}`;
  return `${payload}.${sign(payload).toString("base64url")}`;
}

/**
 * Verify signature, expiry and payload shape. Returns the original targetUrl
 * on success and null for every failure (malformed, tampered, expired, etc.).
 */
export function verifyLinkToken(token: string): string | null {
  try {
    if (typeof token !== "string" || !token || token.length > MAX_TOKEN_LEN) return null;

    const sigAt = token.lastIndexOf(".");
    if (sigAt <= 0 || sigAt === token.length - 1) return null;

    const payload = token.slice(0, sigAt);
    const sigText = token.slice(sigAt + 1);
    // Unpadded base64url of a 32-byte HMAC is always 43 chars.
    if (sigText.length !== 43 || !B64URL_RE.test(sigText)) return null;

    const provided = Buffer.from(sigText, "base64url");
    const expected = sign(payload);
    if (provided.length !== expected.length || !crypto.timingSafeEqual(provided, expected)) {
      return null;
    }

    const expAt = payload.lastIndexOf(".");
    if (expAt <= 0 || expAt === payload.length - 1) return null;

    const urlPart = payload.slice(0, expAt);
    const expPart = payload.slice(expAt + 1);
    if (!B64URL_RE.test(urlPart) || !EXP_RE.test(expPart)) return null;

    const expiresAt = Number.parseInt(expPart, 36);
    if (!Number.isSafeInteger(expiresAt) || expiresAt.toString(36) !== expPart) return null;
    if (expiresAt <= Date.now()) return null;

    const targetUrl = Buffer.from(urlPart, "base64url").toString("utf8");
    if (!targetUrl || targetUrl.length > MAX_TARGET_URL_LEN || CONTROL_RE.test(targetUrl)) {
      return null;
    }
    // Reject non-canonical encodings that would otherwise decode to the same URL.
    if (Buffer.from(targetUrl, "utf8").toString("base64url") !== urlPart) return null;

    return targetUrl;
  } catch {
    return null;
  }
}
