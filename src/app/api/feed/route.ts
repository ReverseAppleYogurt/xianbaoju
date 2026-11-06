import { NextRequest, NextResponse } from "next/server";
import { listNewer } from "@/lib/queries";
import { rateLimit } from "@/lib/ratelimit";
import { clientIp } from "@/lib/req";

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
  const items = await listNewer(Number.isFinite(since) ? since : 0, channel);
  return NextResponse.json({ items }, { headers: { "Cache-Control": "no-store" } });
}
