import { NextRequest, NextResponse } from "next/server";
import { allowedExternalUrl } from "@/lib/allowlist";
import { getSourceHosts } from "@/lib/queries";
import { rateLimit } from "@/lib/ratelimit";
import { clientIp } from "@/lib/req";
import { assertPublicUrl } from "@/lib/ssrf";
import { verifyLinkToken } from "@/lib/link-token";

export const dynamic = "force-dynamic";

/**
 * Dynamic extra hosts are re-read on every hit and filtered to legal public
 * domains, mirroring /go/[id] and /jump. No module-level host cache: a source
 * written to the DB must never gain redirect rights via a stale cache.
 */
function isSafeRedirectHost(rawHost: string): boolean {
  const host = String(rawHost ?? "").toLowerCase();
  if (!host || host.length > 253) return false;
  const labels = host.split(".");
  if (labels.length < 2) return false;
  if (labels.some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return false;
  try {
    assertPublicUrl(`https://${host}`);
    return true;
  } catch {
    return false;
  }
}

/** Every rejected path goes home; no reason, no token echo, no open redirect. */
function redirectHome(req: NextRequest): NextResponse {
  const res = NextResponse.redirect(new URL("/", req.url), 302);
  res.headers.set("X-Robots-Tag", "noindex, nofollow");
  return res;
}

export async function GET(req: NextRequest, ctx: { params: Promise<{ token: string }> }) {
  try {
    const ip = await clientIp();
    if (!rateLimit(`link:${ip}`, 120, 60_000).ok) {
      const res = new NextResponse("请求过于频繁，请稍后再试", {
        status: 429,
        headers: { "Retry-After": "60", "Content-Type": "text/plain; charset=utf-8" },
      });
      res.headers.set("X-Robots-Tag", "noindex, nofollow");
      return res;
    }

    const { token } = await ctx.params;
    if (!token) return redirectHome(req);

    const targetUrl = verifyLinkToken(token);
    if (!targetUrl) return redirectHome(req);

    let extraHosts: string[] = [];
    try {
      extraHosts = (await getSourceHosts()).filter(isSafeRedirectHost);
    } catch {
      /* Source lookup failure only means the static allowlist is used. */
    }

    // Redirect through the normalized URL from the allowlist gate. Raw token
    // payloads are untrusted text and must never become a Location header.
    const target = allowedExternalUrl(targetUrl, extraHosts);
    if (!target) return redirectHome(req);

    const res = NextResponse.redirect(target.href, 302);
    res.headers.set("X-Robots-Tag", "noindex, nofollow");

    // No trackClick here on purpose: the opaque payload carries no postId, and
    // inventing one would add a DB dependency plus wrong attribution. If click
    // stats are needed later, add postId to the signed payload first, then call
    // trackClick with that verified postId.
    return res;
  } catch {
    // Defensive: any unexpected failure becomes a quiet home redirect, never a 500.
    return redirectHome(req);
  }
}
