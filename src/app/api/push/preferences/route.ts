import { NextRequest, NextResponse } from "next/server";
import { getPushSubscriptions } from "@/lib/queries";
import { isAllowedPushSubscriptionEndpoint } from "@/lib/push";
import { normalizeMergeWindow } from "@/lib/push-policy";
import { currentUser } from "@/lib/user-auth";
import { rateLimit } from "@/lib/ratelimit";
import { clientIp } from "@/lib/req";

export const dynamic = "force-dynamic";

/** 偏好回显不做缓存，且所有响应统一 no-store（含错误分支） */
function jsonNoStore(body: unknown, status = 200, extraHeaders: Record<string, string> = {}) {
  return NextResponse.json(body, {
    status,
    headers: { "Cache-Control": "no-store", ...extraHeaders },
  });
}

/**
 * 只读回显「当前浏览器订阅」的免打扰 / 合并窗口偏好。
 * 不返回任何订阅密钥材料，只回 prefs；归属他人一律 403，避免探测订阅是否存在。
 */
export async function GET(req: NextRequest) {
  const ip = await clientIp();
  const local = ip === "local";
  const limited = rateLimit(`push-pref-get:${local ? "__global" : ip}`, local ? 300 : 60, 60_000);
  if (!limited.ok) {
    return jsonNoStore({ error: "too many requests" }, 429, {
      "Retry-After": String(limited.retryAfter),
    });
  }

  const endpoint = req.nextUrl.searchParams.get("endpoint") ?? "";
  if (!isAllowedPushSubscriptionEndpoint(endpoint)) {
    return jsonNoStore({ error: "订阅地址不合法" }, 400);
  }

  const rows = await getPushSubscriptions();
  const row = rows.find((r) => r.endpoint === endpoint);
  const user = await currentUser();
  if (row && row.user_id > 0 && row.user_id !== (user?.id ?? 0)) {
    return jsonNoStore({ error: "该订阅已绑定其它账号" }, 403);
  }
  if (!row) {
    return jsonNoStore({
      ok: true,
      exists: false,
      prefs: { quietStart: "", quietEnd: "", mergeWindowSec: 0 },
    });
  }

  let mergeWindowSec = 0;
  try {
    mergeWindowSec = normalizeMergeWindow(row.merge_window_sec);
  } catch {
    mergeWindowSec = 0;
  }
  return jsonNoStore({
    ok: true,
    exists: true,
    prefs: {
      quietStart: row.quiet_start ?? "",
      quietEnd: row.quiet_end ?? "",
      mergeWindowSec,
    },
  });
}
