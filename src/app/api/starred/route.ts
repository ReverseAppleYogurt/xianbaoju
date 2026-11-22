import { NextRequest, NextResponse } from "next/server";
import { getPostsByIds } from "@/lib/queries";
import { rateLimit } from "@/lib/ratelimit";
import { clientIp } from "@/lib/req";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * 游客「感兴趣」列表的只读解析接口：把 localStorage 里的 id 换成可展示的帖子。
 * 只返回 id/title/channelSlug（getPostsByIds 已限制 published + 最多 100 条 + 参数化），
 * 不接收任何写入、不需要登录、不返回正文或外链，降低被当作爬虫放大器的风险。
 */
export async function POST(req: NextRequest) {
  const contentType = req.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().startsWith("application/json")) {
    return NextResponse.json({ ok: false, error: "unsupported media type" }, { status: 415 });
  }
  const ip = await clientIp();
  // TRUST_PROXY 未配时 clientIp() 返回 "local"，全站共用一个桶；给一个宽松上限，
  // 避免正常访客互相挤爆。接口只读、每次最多回 100 条公开字段，滥用面有限。
  const limit = ip === "local" ? 600 : 30;
  const limited = rateLimit(`starred:${ip}`, limit, 60_000);
  if (!limited.ok) {
    return NextResponse.json(
      { ok: false, error: "too many requests" },
      { status: 429, headers: { "Retry-After": String(limited.retryAfter) } }
    );
  }

  const body = (await req.json().catch(() => ({}))) as { ids?: unknown };
  const ids = Array.isArray(body.ids)
    ? body.ids
        .map((raw) => Number(raw))
        .filter((n) => Number.isInteger(n) && n > 0)
        .slice(0, 100)
    : [];
  if (!ids.length) return NextResponse.json({ ok: true, items: [] });

  const items = await getPostsByIds(ids);
  return NextResponse.json({ ok: true, items });
}
