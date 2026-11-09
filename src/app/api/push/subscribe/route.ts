import { NextRequest, NextResponse } from "next/server";
import { savePushSubscription } from "@/lib/queries";
import { currentUser } from "@/lib/user-auth";
import { rateLimit } from "@/lib/ratelimit";
import { clientIp } from "@/lib/req";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  const contentType = req.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().startsWith("application/json")) {
    return NextResponse.json({ error: "unsupported media type" }, { status: 415 });
  }
  const ip = await clientIp();
  const limited = rateLimit(`push-sub:${ip}`, 10, 60_000);
  if (!limited.ok) {
    return NextResponse.json(
      { error: "too many requests" },
      { status: 429, headers: { "Retry-After": String(limited.retryAfter) } }
    );
  }

  const body = (await req.json().catch(() => null)) as {
    endpoint?: string;
    keys?: { p256dh?: string; auth?: string };
  } | null;

  if (!body?.endpoint || !body.keys?.p256dh || !body.keys?.auth) {
    return NextResponse.json({ error: "订阅信息不完整" }, { status: 400 });
  }
  if (!body.endpoint.startsWith("https://") || body.endpoint.length > 600) {
    return NextResponse.json({ error: "订阅地址不合法" }, { status: 400 });
  }

  // 只接受各浏览器厂商的推送服务：否则这里就成了「让服务器向任意 https 地址发请求」的半盲 SSRF
  const PUSH_HOSTS = [
    "fcm.googleapis.com",
    "android.googleapis.com",
    "push.services.mozilla.com",
    "updates.push.services.mozilla.com",
    "web.push.apple.com",
    ".notify.windows.com",
  ];
  let pushHost = "";
  try {
    pushHost = new URL(body.endpoint).hostname.toLowerCase();
  } catch {
    return NextResponse.json({ error: "订阅地址不合法" }, { status: 400 });
  }
  const hostOk = PUSH_HOSTS.some((h) =>
    h.startsWith(".") ? pushHost.endsWith(h) : pushHost === h
  );
  if (!hostOk) {
    return NextResponse.json({ error: "不支持的推送服务" }, { status: 400 });
  }

  const user = await currentUser();
  await savePushSubscription({
    endpoint: body.endpoint,
    p256dh: body.keys.p256dh,
    auth: body.keys.auth,
    userId: user?.id ?? 0,
  });

  return NextResponse.json({ ok: true });
}
