import { NextRequest, NextResponse } from "next/server";

import { tokenExists, unsubscribeByToken } from "@/lib/email-subscribers";
import { rateLimit } from "@/lib/ratelimit";
import { clientIp } from "@/lib/req";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const HTML_HEAD = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">`;

const STYLE = `font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;max-width:520px;margin:60px auto;padding:0 20px;color:#222`;

function page(title: string, body: string, status: number) {
  return new NextResponse(
    `${HTML_HEAD}<title>${title} · 线报局</title></head>
<body style="${STYLE}">${body}
<p style="margin-top:24px"><a href="/" style="color:#1a6ee0">返回线报局</a></p>
</body></html>`,
    {
      status,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Robots-Tag": "noindex, nofollow",
      },
    }
  );
}

/**
 * 退订：**GET 只渲染确认页，POST 才真正退订**。
 *
 * 为什么不用 GET 直接退订（评审抓过的阻断项）：Outlook Safe Links、Proofpoint、
 * Mimecast 等邮件安全网关会在投递时预取正文链接，GET 即退订会让用户在毫不知情下被退订，
 * 而且没有任何回执。POST 是「用户主动点击表单」的信号，网关不会替用户提交表单。
 * 同时 POST 也天然支持 RFC 8058 的 one-click（List-Unsubscribe-Post 里 body 是
 * `List-Unsubscribe=One-Click`，本路由不校验 body，收到 POST 就退订）。
 */
export async function GET(req: NextRequest) {
  // token 不可枚举，但仍要防把本路由当免费 DB 查询放大器（每请求一次 tokenExists 查库）。
  const ip = await clientIp();
  const limited = rateLimit(`unsubscribe:${ip}`, 20, 60_000);
  if (!limited.ok) return page("请求过于频繁", `<h1>请求过于频繁</h1><p>稍后再试。</p>`, 429);

  const token = (req.nextUrl.searchParams.get("t") ?? "").trim();
  const exists = await tokenExists(token).catch(() => false);
  if (!exists) {
    return page(
      "链接无效",
      `<h1>链接无效</h1><p>退订链接不完整或已失效。如果仍在收到邮件，请直接回复邮件告知我们。</p>`,
      400
    );
  }
  return page(
    "确认退订",
    `<h1>确认退订</h1>
<p>退订后将不再收到「今日精选」邮件。确认吗？</p>
<form method="post" action="/api/unsubscribe?t=${encodeURIComponent(token)}">
  <button type="submit" style="margin-top:12px;padding:8px 18px;border:1px solid #ccc;border-radius:6px;background:#fff;cursor:pointer;font-size:14px">确认退订</button>
</form>
<p style="color:#888;font-size:12px;margin-top:16px">如果你只是打开链接核对，不用担心——没点「确认退订」就不会退订。</p>`,
    200
  );
}

export async function POST(req: NextRequest) {
  // 同 GET：token 不可枚举，但每请求一次 unsubscribeByToken 查库，限流防 DB 查询放大；
  // 20 次/分钟足够正常用户与 RFC 8058 one-click（每邮件只有一次 POST）。
  const ip = await clientIp();
  const limited = rateLimit(`unsubscribe-post:${ip}`, 20, 60_000);
  if (!limited.ok) return page("请求过于频繁", `<h1>请求过于频繁</h1><p>稍后再试。</p>`, 429);

  const token = (req.nextUrl.searchParams.get("t") ?? "").trim();
  const ok = await unsubscribeByToken(token).catch(() => false);
  if (!ok) {
    return page("链接无效", `<h1>链接无效</h1><p>退订链接不完整或已失效。</p>`, 400);
  }
  return page(
    "已退订",
    `<h1>已退订</h1><p>不会再收到每日精选邮件。想重新订阅随时可以再提交一次（会收到确认信）。</p>`,
    200
  );
}
