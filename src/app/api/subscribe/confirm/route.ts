import { NextRequest, NextResponse } from "next/server";

import { confirmByToken } from "@/lib/email-subscribers";
import { rateLimit } from "@/lib/ratelimit";
import { clientIp } from "@/lib/req";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * 确认订阅（双 opt-in）。GET 直接生效：订阅是用户本人提交的，邮件网关预取确认链接
 * 最坏结果只是「提前确认」（后续仍可一键退订），不会像退订那样造成不可逆损失，
 * 因此这里保持一键确认的顺滑体验。
 */
export async function GET(req: NextRequest) {
  // token 不可枚举，但每请求一次 confirmByToken 查库，限流防 DB 查询放大；20 次/分钟
  // 足够宽松，不会破坏单次正常确认（网关预取的最坏结果只是提前确认）。
  const ip = await clientIp();
  const limited = rateLimit(`subscribe-confirm:${ip}`, 20, 60_000);
  if (!limited.ok) {
    return new NextResponse(
      `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<title>请求过于频繁 · 线报局</title></head>
<body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;max-width:520px;margin:60px auto;padding:0 20px;color:#222">
<h1>请求过于频繁</h1><p>操作太快啦，请稍等一分钟再打开确认链接。</p>
<p style="margin-top:24px"><a href="/" style="color:#1a6ee0">返回线报局</a></p>
</body></html>`,
      {
        status: 429,
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Robots-Tag": "noindex, nofollow",
        },
      }
    );
  }

  const token = (req.nextUrl.searchParams.get("t") ?? "").trim();
  // confirmByToken 对已确认 token 已幂等返回 true；false 就是无效/过期/已退订。
  // 不能再拿 pendingByToken 兜底：那会让「未确认且已过期」显示确认成功，但 confirmed_at 并未写入。
  const ok = await confirmByToken(token).catch(() => false);

  const title = ok ? "订阅已确认" : "链接无效或已退订";
  const body = ok
    ? `<h1>订阅已确认</h1><p>明天开始，每天早上会收到一封「今日精选」，只发最多人点开的 8 条线报。</p>
         <p style="color:#888;font-size:13px">不想看了？每封邮件底部都有一键退订。</p>`
    : `<h1>链接无效或已退订</h1><p>确认链接不完整、已过期，或该邮箱已退订。可以回到订阅页重新提交。</p>`;

  return new NextResponse(
    `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<title>${title} · 线报局</title></head>
<body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;max-width:520px;margin:60px auto;padding:0 20px;color:#222">
${body}<p style="margin-top:24px"><a href="/" style="color:#1a6ee0">返回线报局</a></p>
</body></html>`,
    {
      status: ok ? 200 : 400,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Robots-Tag": "noindex, nofollow",
      },
    }
  );
}
