import { NextRequest, NextResponse } from "next/server";
import {
  findMonetizedJumpTarget,
  findWinningJumpLink,
  resolveJumpTarget,
  shouldBlockUpstreamJump,
} from "@/lib/jump-link";
import { getSourceHosts, trackClick } from "@/lib/queries";
import { isUpstreamAffiliateLink } from "@/lib/shop-link";
import { rateLimit } from "@/lib/ratelimit";
import { clientIp } from "@/lib/req";
import { clientIpFromHeaders } from "@/lib/client-ip";
import { assertPublicUrl } from "@/lib/ssrf";
import { POST_ID_RE } from "@/lib/stat-collect";

export const dynamic = "force-dynamic";

/**
 * 正文里的可转链链接（u.jd.com / m.tb.cn / 拼多多 / item.jd.com 等）统一从这里中转。
 *
 * 与 /go/{id} 的区别：/go 依赖 post_links 行 id，而正文链接未必有对应行。
 * 本路由从查询参数取原始 URL，按 p（帖子 id）+ 归一化 raw_url 查库里已有的
 * provider 推广链；命中就跳我方 target_url，没命中才跳原链。
 * 渲染期与跳转期都不调用联盟 API：转链结果全部来自入库/回填阶段已落库的数据。
 */
function isSafeRedirectHost(host: string): boolean {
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

export async function GET(req: NextRequest) {
  // 中转跳转会写日志/被爬虫滥用，按 IP 限流（与 /go 同口径）
  const ip = await clientIp();
  if (!rateLimit(`jump:${ip}`, 120, 60_000).ok) {
    return new NextResponse("请求过于频繁，请稍后再试", {
      status: 429,
      headers: { "Retry-After": "60", "Content-Type": "text/plain; charset=utf-8" },
    });
  }

  const u = req.nextUrl.searchParams.get("u") ?? "";
  if (!u || u.length > 2048) {
    return NextResponse.redirect(new URL("/", req.url), 302);
  }

  // p = 帖子 id：正文链接渲染时带上，用来定位同帖已落库的推广链；
  // 同时透传 X-Jump-Post 响应头。非法值当无归因处理，不查库。
  const rawPost = req.nextUrl.searchParams.get("p") ?? "";
  const postId = POST_ID_RE.test(rawPost) ? Number(rawPost) : null;

  let extraHosts: string[] = [];
  try {
    extraHosts = (await getSourceHosts()).filter(isSafeRedirectHost);
  } catch {
    /* 读源失败只走静态白名单 */
  }

  // /go 同款上游归因链兜底：详情页链接带 p、原链仍是上游联盟短链，且该帖
  // 库内无合法推广目标时，直接回详情页，不替上游结算佣金。
  // 旧口径查库不传白名单，脏 provider 行会被误判为「有推广目标」而放行上游链；
  // 现在与 resolveJumpTarget 同口径。
  if (postId && isUpstreamAffiliateLink(u)) {
    const monetizedTarget = await findMonetizedJumpTarget(postId, u, extraHosts);
    if (shouldBlockUpstreamJump(u, postId, monetizedTarget)) {
      return NextResponse.redirect(new URL(`/p/${postId}`, req.url), 302);
    }
  }

  // 归一化匹配 + 白名单二次闸门 + 查库失败降级，全部收在 jump-link 里。
  const target = await resolveJumpTarget(u, postId, extraHosts);
  if (!target) {
    return new NextResponse("目标域名不在白名单内", { status: 403 });
  }

  // 只有本次 302 确实由库内推广链胜出才记点击；上游拦截 / 403 / 429 / 空 u /
  // 脏推广链回落原链都不记。统计失败不能影响跳转，口径与 /go 一致。
  try {
    if (postId) {
      const promo = await findWinningJumpLink(u, postId, target, extraHosts);
      if (promo) {
        await trackClick(promo.id, postId, {
          path: "/jump",
          referer: req.headers.get("referer"),
          url: req.nextUrl,
          ip: clientIpFromHeaders(req.headers),
          ua: req.headers.get("user-agent") ?? "",
          channelSlug: promo.channel_slug ?? "",
        });
      }
    }
  } catch {
    /* 统计失败不影响跳转 */
  }

  // noindex：中转页不进搜索引擎，SEO 权重留在详情页
  const res = NextResponse.redirect(target.href, 302);
  res.headers.set("X-Robots-Tag", "noindex, nofollow");
  if (postId) res.headers.set("X-Jump-Post", String(postId));
  return res;
}
