import { NextRequest, NextResponse } from "next/server";

import { clientIp } from "@/lib/req";
import { rateLimit } from "@/lib/ratelimit";
import { getPost } from "@/lib/queries";
import { isKnownPageRoute } from "@/lib/stat-collect";
import { recordStat, makePageviewVisitorKey, todayStamp } from "@/lib/stat";
import { classifyDevice, classifyRegion, maskIpLabel } from "@/lib/stat-dimensions";
import {
  riskExtra,
  sanitizeVisitorRisk,
  verifyVisitorToken,
  VISITOR_CONFIRM_COOKIE,
} from "@/lib/visitor-proof";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * 停留/点击/执行证明埋点（全部由前端 JS 主动上报，失败静默、绝不影响页面）：
 * - kind=dwell：详情页停留 ≥2 秒上报一次（不落毫秒数，隐私最小），postId 必须是已发布帖；
 * - kind=ui_click：页面内点击（九宫格桶 + 元素类别进 extra），path 必须命中真实页面路由
 *   白名单（isKnownPageRoute），杜绝把 /wp-login.php 这类扫描目标写进统计；
 * - kind=view_confirm：执行证明。必须携带 proxy 在 HTML 响应下发的 HttpOnly 短期令牌 cookie
 *   （VISITOR_CONFIRM_COOKIE），且令牌与本次请求派生的 visitorKey 匹配、未过期；
 *   令牌缺失/无效或路径不在白名单时静默忽略（200 ignored，绝不落库），不返回 4xx：
 *   本机/被排除 IP 等未下发 cookie 的页面上报不应在浏览器控制台产生错误；
 *   客户端同时上报环境风险位（webdriver/零核/零屏/软件渲染），写入 extra='r<risk>'；
 * - kind=engage：首次用户手势（pointerdown/keydown/touchstart/wheel）上报一次，同样要求有效令牌。
 * 访客键统一与 pageview 同源（makePageviewVisitorKey：IP + 设备大类 + 日），
 * 这样 dwell/ui_click/engage/view_confirm 都能按 visitor_key 关联回 pageview，供「交互真人 UV」统计。
 * probe/crawler 由 UA 判定跳过，避免自愈探针灌水。
 */
const PROBE_UA = /health|self.?heal|uptime|probe|curl|node-fetch/i;

const GRID_RE = /^[1-9]$/;
const EL_RE = /^[abu]$/;
const PROOF_KINDS = new Set(["view_confirm", "engage"]);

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

function targetOfPath(pathname: string): {
  targetType: "post" | "channel" | "site";
  targetId: number;
  channelSlug: string;
} {
  const postMatch = /^\/p\/([^/]+)\/?$/.exec(pathname);
  const channelMatch = /^\/c\/([^/]+)\/?$/.exec(pathname);
  return {
    targetType: postMatch ? "post" : channelMatch ? "channel" : "site",
    targetId: postMatch ? Number(postMatch[1]) || 0 : 0,
    channelSlug: channelMatch?.[1] ?? "",
  };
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
    risk?: unknown;
  };
  const kind = typeof body.kind === "string" ? body.kind : "";
  if (kind !== "dwell" && kind !== "ui_click" && kind !== "view_confirm" && kind !== "engage") {
    return NextResponse.json({ ok: false }, { status: 400 });
  }

  // 未配 TRUST_PROXY 时 ip 恒为 "local"，per-IP 桶会变成全站共享：跳过它，只留全站兜底
  if (ip !== "local") {
    const perIp = rateLimit(`events:${kind}:${ip}`, kind === "ui_click" ? 60 : 30, 60_000);
    if (!perIp.ok) {
      recordRateLimited(req, kind);
      return limited(perIp);
    }
  }
  const global = rateLimit(`events:${kind}:__global`, kind === "ui_click" ? 1200 : 600, 60_000);
  if (!global.ok) {
    recordRateLimited(req, kind);
    return limited(global);
  }

  // 与 pageview 同源派生：同一 IP + 设备大类 + 自然日得到同一 visitor_key
  const device = classifyDevice(ua);
  const visitorKey = makePageviewVisitorKey({
    ip,
    device,
    day: todayStamp().slice(0, 10),
  });

  // 执行证明类事件：必须持有有效短期令牌（proxy 下发），否则静默忽略（不落库、不报错）
  if (PROOF_KINDS.has(kind)) {
    const token = req.cookies.get(VISITOR_CONFIRM_COOKIE)?.value;
    if (!verifyVisitorToken(token, visitorKey)) {
      return NextResponse.json({ ok: true, ignored: true });
    }
  }

  if (kind === "dwell") {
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

  const rawPath = typeof body.path === "string" ? body.path.split("?")[0].slice(0, 512) : "";
  if (!rawPath || !isKnownPageRoute(rawPath)) {
    // 证明类埋点静默忽略，避免未知路径在浏览器控制台刷 400；ui_click 保持既有 400 语义
    if (PROOF_KINDS.has(kind)) return NextResponse.json({ ok: true, ignored: true });
    return NextResponse.json({ ok: false }, { status: 400 });
  }

  if (kind === "view_confirm" || kind === "engage") {
    const target = targetOfPath(rawPath);
    await recordStat(
      {
        kind,
        targetType: target.targetType,
        targetId: target.targetId,
        path: rawPath,
        channelSlug: target.channelSlug,
        visitorKey,
        sourceType: "direct",
        source: "",
        device,
        region: classifyRegion(ip),
        ipLabel: maskIpLabel(ip),
        extra: kind === "view_confirm" ? riskExtra(sanitizeVisitorRisk(body.risk)) : "",
      },
      ip
    );
    return NextResponse.json({ ok: true });
  }

  // ---- ui_click：页面内点击热力 ----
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
