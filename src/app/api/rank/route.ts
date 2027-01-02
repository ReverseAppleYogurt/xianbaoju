import { NextRequest, NextResponse } from "next/server";
import { rankPosts } from "@/lib/queries";
import type { RankWindow } from "@/lib/types";
import { rateLimit } from "@/lib/ratelimit";
import { clientIp } from "@/lib/req";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  // 排行榜是「全表扫描 + 每行两个子查询」的重查询，只靠 15s 缓存兜底不够
  const ip = await clientIp();
  const limited = rateLimit(`rank:${ip}`, 60, 60_000);
  if (!limited.ok) {
    return NextResponse.json(
      { error: "too many requests" },
      { status: 429, headers: { "Retry-After": String(limited.retryAfter) } }
    );
  }

  // 缺省 window 默认 1h；参数存在但不在白名单（含空串）一律 400，
  // 与页面路由 /rank/[window]（非法 404）及 stat-collect 白名单口径一致，不再静默归一
  const raw = req.nextUrl.searchParams.get("window");
  if (raw !== null && raw !== "1h" && raw !== "3h" && raw !== "6h") {
    return NextResponse.json(
      { error: "invalid window", allowed: ["1h", "3h", "6h"] },
      { status: 400, headers: { "Cache-Control": "no-store" } }
    );
  }
  const window: RankWindow = raw ?? "1h";
  // cjx8 数据保护：/api/rank 是机读出口；页面热榜（rankPosts 默认）不受影响
  const items = await rankPosts(window, { excludeCjx8: true });
  return NextResponse.json({ window, items }, { headers: { "Cache-Control": "no-store" } });
}
