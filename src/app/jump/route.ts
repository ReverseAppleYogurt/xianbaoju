import { NextRequest, NextResponse } from "next/server";
import { allowedExternalUrl } from "@/lib/allowlist";
import { getSourceHosts } from "@/lib/queries";
import { rateLimit } from "@/lib/ratelimit";
import { clientIp } from "@/lib/req";
import { assertPublicUrl } from "@/lib/ssrf";
import { POST_ID_RE } from "@/lib/stat-collect";

export const dynamic = "force-dynamic";

/**
 * 正文里的推广短链（u.jd.com / m.tb.cn 等）统一从这里中转跳转。
 *
 * 为什么不放行 renderContent 直连原始短链：
 * - 短链是上游归因链，直连会把佣金送给上游；走站内中转后，未来接好联盟凭据
 *   只需在本路由把 u 换成 affiliate 生成的自家推广链，正文一个字都不用改。
 * - 中转同时提供白名单 + SSRF 闸门、点击限流，避免正文 URL 变成开放重定向入口。
 *
 * 与 /go/{id} 的区别：/go 依赖 post_links 行（id），而正文短链未必有对应行
 * （线上实测 post_links 的 target_url 大多是聚合站原文，不是正文短链）。
 * 本路由直接从查询参数取原始 URL，只做安全校验后 302。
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

  // p = 帖子 id：正文短链渲染时带上，供未来联盟转链做 post_<id> 归因位。
  // 现在只做整数校验并透传到 X-Jump-Post 头（不改变跳转行为）；无效值当无归因处理。
  const rawPost = req.nextUrl.searchParams.get("p") ?? "";
  const postId = POST_ID_RE.test(rawPost) ? rawPost : "";

  let extraHosts: string[] = [];
  try {
    extraHosts = (await getSourceHosts()).filter(isSafeRedirectHost);
  } catch {
    /* 读源失败只走静态白名单 */
  }
  const target = allowedExternalUrl(u, extraHosts);
  if (!target) {
    return new NextResponse("目标域名不在白名单内", { status: 403 });
  }

  // noindex：中转页不进搜索引擎，SEO 权重留在详情页
  const res = NextResponse.redirect(target.href, 302);
  res.headers.set("X-Robots-Tag", "noindex, nofollow");
  if (postId) res.headers.set("X-Jump-Post", postId);
  return res;
}
