import test, { mock } from "node:test";
import assert from "node:assert/strict";

import { signLinkToken, verifyLinkToken } from "../src/lib/link-token.ts";

type LinkTokenGlobal = typeof globalThis & {
  __xianbaojuLinkTokenFallbackKey?: Buffer;
  __xianbaojuLinkTokenFallbackWarned?: boolean;
};

function resetFallback(): void {
  const g = globalThis as LinkTokenGlobal;
  delete g.__xianbaojuLinkTokenFallbackKey;
  delete g.__xianbaojuLinkTokenFallbackWarned;
}

function withSecret(value: string | undefined, fn: () => void): void {
  const had = Object.prototype.hasOwnProperty.call(process.env, "LINK_TOKEN_SECRET");
  const saved = process.env.LINK_TOKEN_SECRET;
  if (value === undefined) delete process.env.LINK_TOKEN_SECRET;
  else process.env.LINK_TOKEN_SECRET = value;
  try {
    fn();
  } finally {
    if (had) process.env.LINK_TOKEN_SECRET = saved;
    else delete process.env.LINK_TOKEN_SECRET;
  }
}

const URL_A = "https://item.jd.com/123456.html?promo=abc&utm_source=test";
const URL_B = "https://item.jd.com/654321.html?promo=def";

test("valid token round-trips, is deterministic and hides the raw query", () => {
  withSecret("secret-a", () => {
    const expiresAt = Date.now() + 60_000;
    const first = signLinkToken(URL_A, { expiresAt });
    const second = signLinkToken(URL_A, { expiresAt });

    assert.equal(verifyLinkToken(first), URL_A);
    assert.equal(first, second, "same url/key/expiry must sign identically");
    assert.equal(first.split(".").length, 3, "payload.sig format expected");
    assert.equal(first.includes("promo=abc"), false, "plain promo params must not be visible");
  });
});

test("tampered payload or signature verifies null", () => {
  withSecret("secret-a", () => {
    const token = signLinkToken(URL_A, { expiresAt: Date.now() + 60_000 });
    const sigAt = token.lastIndexOf(".");
    const payload = token.slice(0, sigAt);
    const sig = token.slice(sigAt + 1);
    const flip = (s: string, i: number): string => (s[i] === "A" ? "B" : "A") + s.slice(i + 1);

    const badPayload = `${flip(payload, 0)}.${sig}`;
    const badSig = `${payload}.${flip(sig, 0)}`;

    assert.notEqual(badPayload, token);
    assert.notEqual(badSig, token);
    assert.equal(verifyLinkToken(badPayload), null);
    assert.equal(verifyLinkToken(badSig), null);
  });
});

test("expired token verifies null while a live token still verifies", () => {
  withSecret("secret-a", () => {
    const expired = signLinkToken(URL_B, { expiresAt: Date.now() - 1000 });
    const live = signLinkToken(URL_B, { expiresAt: Date.now() + 60_000 });

    assert.equal(verifyLinkToken(expired), null);
    assert.equal(verifyLinkToken(live), URL_B);
  });
});

test("missing secret warns once and still works with a process-local fallback", () => {
  resetFallback();
  withSecret(undefined, () => {
    const warn = mock.method(console, "warn", () => {});
    try {
      const expiresAt = Date.now() + 60_000;
      const first = signLinkToken(URL_A, { expiresAt });
      const second = signLinkToken(URL_A, { expiresAt });

      assert.equal(verifyLinkToken(first), URL_A);
      assert.equal(first, second, "fallback key must be stable within one process");
      assert.equal(warn.mock.calls.length, 1, "fallback must warn exactly once per process");
    } finally {
      warn.mock.restore();
      resetFallback();
    }
  });
});

test("tokens signed with different secrets are not interchangeable", () => {
  const expiresAt = Date.now() + 60_000;
  let first = "";
  let second = "";

  withSecret("secret-a", () => {
    first = signLinkToken(URL_A, { expiresAt });
    assert.equal(verifyLinkToken(first), URL_A);
  });
  withSecret("secret-b", () => {
    second = signLinkToken(URL_A, { expiresAt });
    assert.equal(verifyLinkToken(first), null, "secret-a token must fail under secret-b");
    assert.equal(verifyLinkToken(second), URL_A);
  });

  assert.notEqual(first, second);
});

test("malformed tokens fail closed", () => {
  withSecret("secret-a", () => {
    for (const bad of ["", "abc", "a.b", "a.b.c", "x.".repeat(3)]) {
      assert.equal(verifyLinkToken(bad), null);
    }
  });
});
