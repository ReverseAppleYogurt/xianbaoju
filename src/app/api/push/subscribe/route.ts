import { NextRequest, NextResponse } from "next/server";
import {
  deletePushSubscription,
  getPushSubscriptionOwner,
  savePushSubscription,
} from "@/lib/queries";
import { isAllowedPushSubscriptionEndpoint, isValidPushSubscriptionKeyMaterial } from "@/lib/push";
import { currentUser } from "@/lib/user-auth";
import { rateLimit } from "@/lib/ratelimit";
import { clientIp } from "@/lib/req";

export const dynamic = "force-dynamic";

type SubscriptionBody = {
  endpoint?: string;
  keys?: { p256dh?: string; auth?: string };
};

async function readBody(req: NextRequest): Promise<SubscriptionBody | null> {
  return (await req.json().catch(() => null)) as SubscriptionBody | null;
}

function badRequest(error: string) {
  return NextResponse.json({ error }, { status: 400 });
}

/**
 * 订阅/退订限流：TRUST_PROXY 未设时 clientIp() 恒为 "local"（见 client-ip.ts），
 * per-IP 桶会退化成全站桶，10 次/分钟会让 11 个不同客户端被误 429，且订阅与退订互相锁死。
 * 参照 checkSubscribeLimit：local 跳过 per-IP 桶，只走独立的高上限全局桶兜底。
 */
function checkLimit(ip: string, action: "sub" | "unsub") {
  const local = ip === "local";
  return rateLimit(
    local ? `push-${action}:__global` : `push-${action}:${ip}`,
    local ? 200 : 10,
    60_000
  );
}

export async function POST(req: NextRequest) {
  const contentType = req.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().startsWith("application/json")) {
    return NextResponse.json({ error: "unsupported media type" }, { status: 415 });
  }
  const ip = await clientIp();
  const limited = checkLimit(ip, "sub");
  if (!limited.ok) {
    return NextResponse.json(
      { error: "too many requests" },
      { status: 429, headers: { "Retry-After": String(limited.retryAfter) } }
    );
  }

  const body = await readBody(req);
  if (!body?.endpoint || !body.keys?.p256dh || !body.keys?.auth) {
    return badRequest("订阅信息不完整");
  }
  if (!isAllowedPushSubscriptionEndpoint(body.endpoint)) {
    return badRequest("订阅地址不合法");
  }
  // 密钥材料格式/长度校验：p256dh 必须是合法的 65 字节未压缩 P-256 公钥（0x04 开头），
  // auth 必须是 16 字节 base64url；否则任意垃圾串都会被写进库并拖到发送阶段才失败。
  if (!isValidPushSubscriptionKeyMaterial(body.keys.p256dh, body.keys.auth)) {
    return badRequest("订阅信息不合法");
  }

  const user = await currentUser();
  // 只放行「未绑定 / 匿名 / 绑定给本人」的订阅：否则登录用户拿一个已知的
  // endpoint 就能把它改绑到自己名下，让原用户的规则失效并可能全量误推。
  if (user) {
    const owner = await getPushSubscriptionOwner(body.endpoint);
    if (owner && owner.user_id > 0 && owner.user_id !== user.id) {
      return NextResponse.json({ error: "该订阅已绑定其它账号" }, { status: 403 });
    }
  }
  await savePushSubscription({
    endpoint: body.endpoint,
    p256dh: body.keys.p256dh,
    auth: body.keys.auth,
    userId: user?.id ?? 0,
  });

  return NextResponse.json({ ok: true });
}

/**
 * 关闭浏览器推送：客户端先 sub.unsubscribe() 停本机，再调这里删除服务端记录。
 * 只删本人或匿名订阅；他人 endpoint 一律 403，避免被第三方静默掉线。
 */
export async function DELETE(req: NextRequest) {
  const contentType = req.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().startsWith("application/json")) {
    return NextResponse.json({ error: "unsupported media type" }, { status: 415 });
  }
  const ip = await clientIp();
  const limited = checkLimit(ip, "unsub");
  if (!limited.ok) {
    return NextResponse.json(
      { error: "too many requests" },
      { status: 429, headers: { "Retry-After": String(limited.retryAfter) } }
    );
  }

  const body = await readBody(req);
  if (!body?.endpoint || !body.keys?.p256dh || !body.keys?.auth) {
    return badRequest("订阅信息不完整");
  }
  if (!isAllowedPushSubscriptionEndpoint(body.endpoint)) {
    return badRequest("订阅地址不合法");
  }
  if (!isValidPushSubscriptionKeyMaterial(body.keys.p256dh, body.keys.auth)) {
    return badRequest("订阅信息不合法");
  }

  const user = await currentUser();
  const owner = await getPushSubscriptionOwner(body.endpoint);
  if (owner && owner.user_id > 0 && owner.user_id !== (user?.id ?? 0)) {
    return NextResponse.json({ error: "该订阅已绑定其它账号" }, { status: 403 });
  }
  await deletePushSubscription(body.endpoint, user?.id ?? 0);

  return NextResponse.json({ ok: true });
}
