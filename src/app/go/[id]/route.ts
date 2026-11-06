import { NextRequest, NextResponse } from "next/server";
import { getLink, getSourceHosts, trackClick } from "@/lib/queries";
import { isAllowedUrl } from "@/lib/allowlist";
import { isUpstreamAffiliateUrl } from "@/lib/jd-union-pure";
import { rateLimit } from "@/lib/ratelimit";
import { clientIp } from "@/lib/req";

export const dynamic = "force-dynamic";

let hostCache: { hosts: string[]; at: number } | null = null;

async function sourceHosts(): Promise<string[]> {
  if (!hostCache || Date.now() - hostCache.at > 60_000) {
    hostCache = { hosts: await getSourceHosts(), at: Date.now() };
  }
  return hostCache.hosts;
}

export async function GET(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const linkId = Number(id);
  if (!Number.isInteger(linkId) || linkId <= 0) {
    return NextResponse.redirect(new URL("/", req.url), 302);
  }

  // 每次点击会写 3 条记录并触发 sql.js 整库落盘，不限流就是一个低成本的写放大放大器。
  // 120 次/分对真人足够（一页 20 条也不可能一分钟点 120 次）。
  const ip = await clientIp();
  if (!rateLimit(`go:${ip}`, 120, 60_000).ok) {
    return new NextResponse("请求过于频繁，请稍后再试", {
      status: 429,
      headers: { "Retry-After": "60", "Content-Type": "text/plain; charset=utf-8" },
    });
  }

  const link = await getLink(linkId);
  if (!link) {
    return NextResponse.redirect(new URL("/", req.url), 302);
  }

  // 存量库里可能还留着未转链的上游推广短链：只拦截，不改库、不 trackClick。
  if (isUpstreamAffiliateUrl(link.target_url)) {
    console.warn(
      JSON.stringify({
        event: "upstream_affiliate_blocked",
        linkId: link.id,
        postId: link.post_id,
      })
    );
    return NextResponse.redirect(new URL(`/p/${link.post_id}`, req.url), 302);
  }

  if (!isAllowedUrl(link.target_url, await sourceHosts())) {
    return new NextResponse("目标域名不在白名单内", { status: 403 });
  }

  try {
    await trackClick(link.id, link.post_id);
  } catch {
    /* 统计失败不影响跳转 */
  }

  return NextResponse.redirect(link.target_url, 302);
}
