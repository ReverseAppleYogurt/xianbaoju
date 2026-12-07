/**
 * Opaque outbound link token.
 *
 * Wire format (all text segments are ASCII):
 *   legacy    = payload + "." + sig
 *   payload   = base64url(UTF-8 targetUrl) + "." + expiresAt.toString(36)
 *
 *   attributed token (tb-material ad slot) =
 *     "v1" + "." + urlPart + "." + expPart + ".tb-material." + categoryPart + "." + sig
 *   categoryPart = "-" (no category) or base64url(whitelisted category key)
 *
 *   sig = base64url(HMAC-SHA256(key, payload)) — every metadata segment is
 *   inside the signed payload, so changing source or category breaks the HMAC.
 *
 * The key comes only from process.env.LINK_TOKEN_SECRET. If it is missing, a
 * random 32-byte key is generated once per process and kept on globalThis;
 * tokens made with that fallback cannot survive a restart. No hardcoded key,
 * and no key is ever exposed to client code.
 *
 * Signing is deterministic for the same input, key and expiresAt so tests and
 * caches can rely on byte-identical output. Verification never throws and
 * fails closed on malformed / tampered / expired tokens.
 */

import crypto from "node:crypto";
import { normalizeCategory } from "./post-categories.ts";

const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_TARGET_URL_LEN = 4096;
const MAX_TOKEN_LEN = 8192;
const B64URL_RE = /^[A-Za-z0-9_-]+$/;
const EXP_RE = /^[0-9a-z]+$/;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

/** 固定来源与品类哨兵；"v1" 只标记线格式，不是元数据。 */
const ATTRIBUTED_VERSION = "v1";
const ATTRIBUTED_SOURCE = "tb-material";
const NO_CATEGORY = "-";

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

export type AttributedLinkTokenOptions = LinkTokenOptions & {
  /** 必须是 post-categories.ts 的白名单 key；空值表示不携带品类元数据。 */
  category?: string | null;
};

export type AttributedLinkTokenPayload = {
  targetUrl: string;
  /** 新 token 恒为 "tb-material"；兼容的旧 token 没有来源元数据，返回 null。 */
  source: "tb-material" | null;
  /** 新 token 携带的白名单品类；未携带或旧 token 返回 null。 */
  category: string | null;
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

/** Shared signer input validation; both token formats use the same rules. */
function encodeTargetAndExpiry(
  targetUrl: string,
  opts: LinkTokenOptions
): { urlPart: string; expPart: string } {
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

  return {
    urlPart: Buffer.from(targetUrl, "utf8").toString("base64url"),
    expPart: expiresAt.toString(36),
  };
}

/** HMAC check before any payload parsing; returns the authenticated payload. */
function verifiedPayload(token: string): string | null {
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
  return payload;
}

/** null = expired or malformed; callers must fail closed on null. */
function decodeExpiry(expPart: string): number | null {
  if (!EXP_RE.test(expPart)) return null;
  const expiresAt = Number.parseInt(expPart, 36);
  if (!Number.isSafeInteger(expiresAt) || expiresAt.toString(36) !== expPart) return null;
  return expiresAt > Date.now() ? expiresAt : null;
}

function decodeTargetUrl(urlPart: string): string | null {
  if (!urlPart || !B64URL_RE.test(urlPart)) return null;
  const targetUrl = Buffer.from(urlPart, "base64url").toString("utf8");
  if (!targetUrl || targetUrl.length > MAX_TARGET_URL_LEN || CONTROL_RE.test(targetUrl)) {
    return null;
  }
  // Reject non-canonical encodings that would otherwise decode to the same URL.
  if (Buffer.from(targetUrl, "utf8").toString("base64url") !== urlPart) return null;
  return targetUrl;
}

/**
 * null = no category, undefined = invalid (non-whitelisted or non-canonical).
 * Keeping them distinct lets verification reject tampering instead of silently
 * downgrading a category to "none".
 */
function decodeCategory(catPart: string): string | null | undefined {
  if (catPart === NO_CATEGORY) return null;
  if (!catPart || !B64URL_RE.test(catPart)) return undefined;
  const raw = Buffer.from(catPart, "base64url").toString("utf8");
  if (!raw || Buffer.from(raw, "utf8").toString("base64url") !== catPart) return undefined;
  const normalized = normalizeCategory(raw);
  if (!normalized || normalized !== raw) return undefined;
  return normalized;
}

/** Create an opaque token for targetUrl. Throws only on invalid signer input. */
export function signLinkToken(targetUrl: string, opts: LinkTokenOptions = {}): string {
  const { urlPart, expPart } = encodeTargetAndExpiry(targetUrl, opts);
  const payload = `${urlPart}.${expPart}`;
  return `${payload}.${sign(payload).toString("base64url")}`;
}

/**
 * Verify signature, expiry and payload shape. Returns the original targetUrl
 * on success and null for every failure (malformed, tampered, expired, etc.).
 */
export function verifyLinkToken(token: string): string | null {
  try {
    const payload = verifiedPayload(token);
    if (!payload) return null;
    const parts = payload.split(".");
    if (parts.length !== 2 || !decodeExpiry(parts[1])) return null;
    return decodeTargetUrl(parts[0]);
  } catch {
    return null;
  }
}

/**
 * Sign a link with attribution metadata for the tb-material ad slot.
 *
 * Only a whitelisted category and the fixed source are carried; both are part
 * of the HMAC payload. An absent category is allowed (no attribution), but an
 * explicitly supplied non-whitelisted category is rejected at signing time.
 */
export function signAttributedLinkToken(
  targetUrl: string,
  opts: AttributedLinkTokenOptions = {}
): string {
  const { urlPart, expPart } = encodeTargetAndExpiry(targetUrl, opts);
  const raw = opts.category ?? "";
  if (typeof raw !== "string") {
    throw new TypeError("link token category must be a string");
  }
  const category = raw ? normalizeCategory(raw) : "";
  if (raw && !category) {
    throw new TypeError("link token category must be a whitelisted category key");
  }
  const catPart = category ? Buffer.from(category, "utf8").toString("base64url") : NO_CATEGORY;
  const payload = `${ATTRIBUTED_VERSION}.${urlPart}.${expPart}.${ATTRIBUTED_SOURCE}.${catPart}`;
  return `${payload}.${sign(payload).toString("base64url")}`;
}

/**
 * Verify an attributed token and return its target plus metadata.
 *
 * Legacy tokens (no metadata) still verify so previously issued links keep
 * working, but they carry no source/category and therefore no attribution.
 * Every failure returns null — never throws, never returns an unverified URL.
 */
export function verifyAttributedLinkToken(token: string): AttributedLinkTokenPayload | null {
  try {
    const payload = verifiedPayload(token);
    if (!payload) return null;
    const parts = payload.split(".");

    if (parts[0] === ATTRIBUTED_VERSION) {
      if (parts.length !== 5) return null;
      const [, urlPart, expPart, source, catPart] = parts;
      if (source !== ATTRIBUTED_SOURCE || !decodeExpiry(expPart)) return null;
      const category = decodeCategory(catPart);
      if (category === undefined) return null;
      const targetUrl = decodeTargetUrl(urlPart);
      if (!targetUrl) return null;
      return { targetUrl, source: ATTRIBUTED_SOURCE, category };
    }

    if (parts.length === 2 && decodeExpiry(parts[1])) {
      const targetUrl = decodeTargetUrl(parts[0]);
      return targetUrl ? { targetUrl, source: null, category: null } : null;
    }
    return null;
  } catch {
    return null;
  }
}
