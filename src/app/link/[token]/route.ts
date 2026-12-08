import { NextRequest, NextResponse } from "next/server";
import { allowedExternalUrl } from "@/lib/allowlist";
import { verifyAttributedLinkToken } from "@/lib/link-token";
import { trackMaterialClickFromRequest } from "@/lib/material-click.server";
import { rateLimit } from "@/lib/ratelimit";
import { clientIp } from "@/lib/req";

export const dynamic = "force-dynamic";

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

    const decoded = verifyAttributedLinkToken(token);
    if (!decoded) return redirectHome(req);

    // Static allowlist only: a DB-written source must never gain redirect rights
    // on this route. Redirect through the normalized href, never the raw payload.
    const target = allowedExternalUrl(decoded.targetUrl, []);
    if (!target) return redirectHome(req);

    const res = NextResponse.redirect(target.href, 302);
    res.headers.set("X-Robots-Tag", "noindex, nofollow");

    // 站内归因走独立 ui_click 事件；trackMaterialClick 内部吞掉统计异常，
    // 即使写库失败也保持上面的 302 响应。
    void trackMaterialClickFromRequest({ category: decoded.category, req }).catch(() => {});

    return res;
  } catch {
    // Defensive: any unexpected failure becomes a quiet home redirect, never a 500.
    return redirectHome(req);
  }
}
