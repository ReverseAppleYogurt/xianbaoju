import { NextRequest, NextResponse } from "next/server";

/** 退出伪装是动态行为，不能被静态化或被共享缓存复用 Set-Cookie。 */
export const dynamic = "force-dynamic";

/** 只允许站内相对路径，挡住 //host 与反斜杠/控制字符造成的开放重定向。 */
function safeNext(raw: string | null): string {
  if (!raw || !raw.startsWith("/") || raw.startsWith("//") || /[\\\u0000-\u001f\u007f]/.test(raw)) {
    return "/";
  }
  return raw;
}

/**
 * 「退出上班模式」的无 JS 兜底，只做这一件事：把展示偏好写回默认主题再回站内。
 * 客户端 JS 正常时 ThemeSwitcher 会 preventDefault 走 applyTheme（无刷新）；
 * 只有 hydration 失败 / chunk 被缓存挡掉 / cookie 写失败时才会真的走到服务端。
 *
 * 刻意不接受 `to` 参数：否则跨站 `<img>` / 预取 / 扫描器只要 GET 一次就能把
 * 受害者主题静默改成 work-theme，正是本轮要修的「切不回来」。
 */
export function GET(request: NextRequest) {
  const next = safeNext(new URL(request.url).searchParams.get("next"));
  // Location 用相对路径：拿 request.url / Host 头拼绝对地址会被伪造 Host 放大成开放重定向。
  const response = new NextResponse(null, {
    status: 303,
    headers: { Location: next, "Cache-Control": "no-store" },
  });
  // 客户端 applyTheme / currentTheme 需要读它，不能设 httpOnly。
  response.cookies.set("theme", "light-theme", {
    path: "/",
    maxAge: 31536000,
    sameSite: "lax",
  });
  return response;
}
