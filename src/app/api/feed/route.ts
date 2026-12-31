import { NextRequest, NextResponse } from "next/server";
import { listNewer } from "@/lib/queries";
import { toPublicFeedItem } from "@/lib/feed-items";
import { rateLimit } from "@/lib/ratelimit";
import { clientIp } from "@/lib/req";
import { plainSummary } from "@/lib/seo-geo";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  // 客户端正常是 30s 轮询（SSE 不可用时的降级），120 次/分留足冗余，同时挡住脚本刷
  const ip = await clientIp();
  const limited = rateLimit(`feed:${ip}`, 120, 60_000);
  if (!limited.ok) {
    return NextResponse.json(
      { error: "too many requests" },
      { status: 429, headers: { "Retry-After": String(limited.retryAfter) } }
    );
  }

  const since = Number(req.nextUrl.searchParams.get("since") ?? 0);
  const channel = req.nextUrl.searchParams.get("channel") ?? undefined;
  const posts = await listNewer(Number.isFinite(since) ? since : 0, channel);
  // 公开 JSON 走白名单裁剪（toPublicFeedItem），绝不能 ...p 展开整行：
  // fingerprint/pv/clicks/source_url 等内部与运营字段不得外泄
  const items = posts.map((p) => toPublicFeedItem(p, plainSummary(p.content, 300)));
  return NextResponse.json({ items }, { headers: { "Cache-Control": "no-store" } });
}
