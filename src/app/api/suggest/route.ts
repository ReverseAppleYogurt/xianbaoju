import { NextRequest, NextResponse } from "next/server";
import { clientIp } from "@/lib/req";
import { rateLimit } from "@/lib/ratelimit";
import { suggest } from "@/lib/suggest";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const ip = await clientIp();
  const gate = rateLimit(`suggest:${ip}`, 60, 60_000);
  if (!gate.ok) {
    return NextResponse.json(
      { items: [] },
      {
        status: 429,
        headers: { "Retry-After": String(gate.retryAfter), "Cache-Control": "no-store" },
      }
    );
  }

  const q = (req.nextUrl.searchParams.get("q") ?? "").slice(0, 40);
  try {
    const items = await suggest(q);
    return NextResponse.json({ items }, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    // 建议失败不影响搜索本身，返回空列表即可
    console.error("[suggest] 生成失败：", err);
    return NextResponse.json({ items: [] }, { headers: { "Cache-Control": "no-store" } });
  }
}
