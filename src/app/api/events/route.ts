import { NextRequest, NextResponse } from "next/server";

import { clientIp } from "@/lib/req";
import { rateLimit } from "@/lib/ratelimit";
import { getPost } from "@/lib/queries";
import { recordStat, makeVisitorKey, todayStamp } from "@/lib/stat";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * 详情页停留埋点：只接受 kind=dwell + 正整数 postId，不落毫秒数（隐私最小）。
 * 命中页面可见性变化/pagehide 时由前端 sendBeacon 上报；统计口径与 PV/UV 完全隔离，
 * 失败静默，绝不影响页面。probe/crawler 由 UA 判定跳过，避免自愈探针灌水。
 */
const PROBE_UA = /health|self.?heal|uptime|probe|curl|node-fetch/i;

export async function POST(req: NextRequest) {
  const ua = req.headers.get("user-agent") ?? "";
  if (PROBE_UA.test(ua)) return NextResponse.json({ ok: true, ignored: true });

  const ip = await clientIp();
  const body = (await req.json().catch(() => ({}))) as { kind?: unknown; postId?: unknown };
  if (body.kind !== "dwell") return NextResponse.json({ ok: false }, { status: 400 });
  const postId = Number(body.postId);
  if (!Number.isSafeInteger(postId) || postId <= 0) {
    return NextResponse.json({ ok: false }, { status: 400 });
  }
  // 只给已发布帖记停留：任意 id 不进库，避免灌水与脏数据；getPost 自带 published 闸门
  if (!(await getPost(postId))) return NextResponse.json({ ok: false }, { status: 404 });

  // 未配 TRUST_PROXY 时 ip 恒为 "local"，per-IP 桶会变成全站 30/min：跳过它，只留全站兜底
  if (ip !== "local") {
    const limited = rateLimit(`dwell:${ip}`, 30, 60_000);
    if (!limited.ok) {
      return NextResponse.json(
        { ok: false, error: "too many requests" },
        { status: 429, headers: { "Retry-After": String(limited.retryAfter) } }
      );
    }
  }
  const global = rateLimit("dwell:__global", 600, 60_000);
  if (!global.ok) {
    return NextResponse.json(
      { ok: false, error: "too many requests" },
      { status: 429, headers: { "Retry-After": String(global.retryAfter) } }
    );
  }

  await recordStat({
    kind: "dwell",
    targetType: "post",
    targetId: postId,
    path: `/p/${postId}`,
    channelSlug: "",
    visitorKey: makeVisitorKey({ ip, ua, day: todayStamp().slice(0, 10) }),
    sourceType: "direct",
    source: "",
  });

  return NextResponse.json({ ok: true });
}
