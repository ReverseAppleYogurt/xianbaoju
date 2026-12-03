import { NextRequest, NextResponse } from "next/server";

import { clientIp } from "@/lib/req";
import { rateLimit } from "@/lib/ratelimit";
import { getPost } from "@/lib/queries";
import { isKnownPageRoute } from "@/lib/stat-collect";
import { recordStat, makeVisitorKey, todayStamp } from "@/lib/stat";
import { classifyDevice, classifyRegion, maskIpLabel } from "@/lib/stat-dimensions";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * 停留/点击埋点：
 * - kind=dwell：详情页停留 ≥2 秒上报一次（不落毫秒数，隐私最小），postId 必须是已发布帖；
 * - kind=ui_click：页面内点击（九宫格桶 + 元素类别进 extra），path 必须命中真实页面路由
 *   白名单（isKnownPageRoute），杜绝把 /wp-login.php 这类扫描目标写进统计。
 * 命中页面可见性变化/pagehide 时由前端 sendBeacon 上报；失败静默，绝不影响页面。
 * probe/crawler 由 UA 判定跳过，避免自愈探针灌水。
 */
const PROBE_UA = /health|self.?heal|uptime|probe|curl|node-fetch/i;

const GRID_RE = /^[1-9]$/;
const EL_RE = /^[abu]$/;

function limited(res: { ok: boolean; retryAfter: number }) {
  return NextResponse.json(
    { ok: false, error: "too many requests" },
    { status: 429, headers: { "Retry-After": String(res.retryAfter) } }
  );
}

/** 限流触发时落一条 sec 事件（每 IP 节流防风暴），供后台安全预警面板 */
function recordRateLimited(req: NextRequest, kind: string): void {
  void (async () => {
    try {
      const ip = await clientIp();
      if (!rateLimit(`seclog:${ip}`, ip === "local" ? 300 : 5, 60_000).ok) return;
      const ua = req.headers.get("user-agent") ?? "";
      await recordStat(
        {
          kind: "sec",
          targetType: "site",
          targetId: 0,
          path: "/api/events",
          channelSlug: "",
          visitorKey: "",
          sourceType: "security",
          source: "rate_limited",
          device: classifyDevice(ua),
          region: classifyRegion(ip),
          ipLabel: maskIpLabel(ip),
          extra: kind,
        },
        ip
      );
    } catch {
      /* 统计失败不影响响应 */
    }
  })();
}

export async function POST(req: NextRequest) {
  const ua = req.headers.get("user-agent") ?? "";
  if (PROBE_UA.test(ua)) return NextResponse.json({ ok: true, ignored: true });

  const ip = await clientIp();
  const body = (await req.json().catch(() => ({}))) as {
    kind?: unknown;
    postId?: unknown;
    path?: unknown;
    grid?: unknown;
    el?: unknown;
  };
  if (body.kind !== "dwell" && body.kind !== "ui_click") {
    return NextResponse.json({ ok: false }, { status: 400 });
  }

  // 未配 TRUST_PROXY 时 ip 恒为 "local"，per-IP 桶会变成全站共享：跳过它，只留全站兜底
  if (ip !== "local") {
    const perIp = rateLimit(
      `events:${body.kind}:${ip}`,
      body.kind === "ui_click" ? 60 : 30,
      60_000
    );
    if (!perIp.ok) {
      recordRateLimited(req, body.kind);
      return limited(perIp);
    }
  }
  const global = rateLimit(
    `events:${body.kind}:__global`,
    body.kind === "ui_click" ? 1200 : 600,
    60_000
  );
  if (!global.ok) {
    recordRateLimited(req, body.kind);
    return limited(global);
  }

  const visitorKey = makeVisitorKey({ ip, ua, day: todayStamp().slice(0, 10) });

  if (body.kind === "dwell") {
    const postId = Number(body.postId);
    if (!Number.isSafeInteger(postId) || postId <= 0) {
      return NextResponse.json({ ok: false }, { status: 400 });
    }
    // 只给已发布帖记停留：任意 id 不进库，避免灌水与脏数据；getPost 自带 published 闸门
    if (!(await getPost(postId))) return NextResponse.json({ ok: false }, { status: 404 });

    await recordStat(
      {
        kind: "dwell",
        targetType: "post",
        targetId: postId,
        path: `/p/${postId}`,
        channelSlug: "",
        visitorKey,
        sourceType: "direct",
        source: "",
      },
      ip
    );
    return NextResponse.json({ ok: true });
  }

  // ---- ui_click：页面内点击热力 ----
  const rawPath = typeof body.path === "string" ? body.path.split("?")[0].slice(0, 512) : "";
  if (!rawPath || !isKnownPageRoute(rawPath)) {
    return NextResponse.json({ ok: false }, { status: 400 });
  }
  const grid = Number(body.grid);
  const el = typeof body.el === "string" ? body.el : "";
  if (!GRID_RE.test(String(grid)) || !EL_RE.test(el)) {
    return NextResponse.json({ ok: false }, { status: 400 });
  }

  await recordStat(
    {
      kind: "ui_click",
      targetType: "site",
      targetId: 0,
      path: rawPath,
      channelSlug: "",
      visitorKey,
      sourceType: "direct",
      source: "",
      extra: JSON.stringify({ g: grid, el }),
    },
    ip
  );
  return NextResponse.json({ ok: true });
}
