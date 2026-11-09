import { NextRequest, NextResponse } from "next/server";
import { getReadIds } from "@/lib/queries";
import { run } from "@/lib/db";
import { rateLimit } from "@/lib/ratelimit";
import { clientIp } from "@/lib/req";
import { currentUser } from "@/lib/user-auth";
import { stampMinutesAgo } from "@/lib/format";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** 单次上报最多接受的可读条目数（前端本地缓存最多 600，分批时每批远小于此值） */
const MAX_IDS = 200;

/**
 * 清洗上报的 ids：丢弃非正整数、去重、截断到 MAX_IDS。
 * 入参来自客户端 JSON，类型不可信，所以按 unknown 处理。
 */
function normalizeIds(input: unknown): number[] {
  if (!Array.isArray(input)) return [];
  const seen = new Set<number>();
  for (const raw of input) {
    const n = Number(raw);
    if (!Number.isInteger(n) || n <= 0) continue;
    seen.add(n);
    if (seen.size >= MAX_IDS) break;
  }
  return Array.from(seen);
}

export async function GET() {
  const user = await currentUser();
  if (!user) return NextResponse.json({ ids: [] });
  return NextResponse.json({ ids: await getReadIds(user.id) });
}

export async function POST(req: NextRequest) {
  const contentType = req.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().startsWith("application/json")) {
    return NextResponse.json({ ok: false, error: "unsupported media type" }, { status: 415 });
  }
  const user = await currentUser();
  if (!user) return NextResponse.json({ ok: false });

  const ip = await clientIp();
  // 前端 queueSync 是 1.5s 防抖批量上报，极限约 40 次/分钟，故取 60 留余量
  const limited = rateLimit(`read:${ip}`, 60, 60_000);
  if (!limited.ok) {
    return NextResponse.json(
      { ok: false, error: "too many requests" },
      { status: 429, headers: { "Retry-After": String(limited.retryAfter) } }
    );
  }

  const body = (await req.json().catch(() => ({}))) as { ids?: unknown };
  const ids = normalizeIds(body.ids);

  if (ids.length) {
    // 一条多值 INSERT OR IGNORE，只落盘一次（逐条 markRead 会触发 N 次整库持久化）
    const now = stampMinutesAgo(0);
    const values = ids.map(() => "(?, ?, ?)").join(",");
    const params: unknown[] = [];
    for (const id of ids) params.push(user.id, id, now);
    await run(
      `INSERT OR IGNORE INTO read_marks (user_id, post_id, created_at) VALUES ${values}`,
      params
    );
  }

  return NextResponse.json({ ok: true, saved: ids.length });
}
