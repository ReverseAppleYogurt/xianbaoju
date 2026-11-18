import { NextRequest, NextResponse } from "next/server";
import { getLink, getSourceHosts, trackClick } from "@/lib/queries";
import { allowedExternalUrl } from "@/lib/allowlist";
import { isUpstreamAffiliateLink } from "@/lib/shop-link";
import { rateLimit } from "@/lib/ratelimit";
import { clientIp } from "@/lib/req";
import { clientIpFromHeaders } from "@/lib/client-ip";
import { assertPublicUrl } from "@/lib/ssrf";

export const dynamic = "force-dynamic";

/**
 * 动态白名单只接受合法公网域名，且每次点击重新取。
 *
 * 之前用模块级 `hostCache`：既违反 constraints 的「跨请求缓存必须挂 globalThis 且可失效」，
 * 又让 sources 表新写入的任意域名在 60 秒内自动获得跳转权限。这里不做 is_active 过滤——
 * 采集源停用不应让历史帖子里的链接变 403；真正的闸门是「合法域名 + 非内网」。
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

export async function GET(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const linkId = Number(id);
  if (!Number.isInteger(linkId) || linkId <= 0) {
    return NextResponse.redirect(new URL("/", req.url), 302);
  }

  // 每次点击会写 3 条记录（WAL），不限流就是一个低成本的写放大放大器。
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
  // 但 provider 非空表示这条是「我们自己调用联盟接口生成的推广链接」——
  // 京东联盟的 clickURL 本身就是 u.jd.com 形态，不区分来源会把自家收益也拦掉。
  // 用 isUpstreamAffiliateLink 统一判定（覆盖京东系 + 淘宝客 s.click.taobao.com/uland/tb.cn
  // 与多多进宝 p.pinduoduo.com），provider 为空的上游归因链一律拦回详情页，
  // 否则佣金归上游且站内还记一次点击（2026-11-17 扫描 H2）。
  if (!link.provider && isUpstreamAffiliateLink(link.target_url)) {
    console.warn(
      JSON.stringify({
        event: "upstream_affiliate_blocked",
        linkId: link.id,
        postId: link.post_id,
      })
    );
    return NextResponse.redirect(new URL(`/p/${link.post_id}`, req.url), 302);
  }

  let extraHosts: string[] = [];
  try {
    extraHosts = (await getSourceHosts()).filter(isSafeRedirectHost);
  } catch {
    /* 读源失败时只走静态白名单，不阻断跳转 */
  }
  // 用结构校验后的归一化 URL 跳转：DB 里的历史脏数据可能带 userinfo、反斜杠
  // 或编码变体，直接把原串交给 Location 会造成地址栏伪装 / 开放重定向。
  const target = allowedExternalUrl(link.target_url, extraHosts);
  if (!target) {
    return new NextResponse("目标域名不在白名单内", { status: 403 });
  }

  try {
    await trackClick(link.id, link.post_id, {
      path: `/go/${id}`,
      referer: req.headers.get("referer"),
      url: req.nextUrl,
      ip: clientIpFromHeaders(req.headers),
      ua: req.headers.get("user-agent") ?? "",
      channelSlug: link.channel_slug ?? "",
    });
  } catch {
    /* 统计失败不影响跳转 */
  }

  return NextResponse.redirect(target.href, 302);
}
