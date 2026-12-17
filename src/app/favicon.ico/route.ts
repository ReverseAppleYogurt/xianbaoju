/**
 * 浏览器默认会探测 /favicon.ico。
 * 我们只有 app/icon.svg，这里做一次永久跳转，避免控制台出现 404。
 */
export const dynamic = "force-static";

export function GET() {
  return new Response(null, {
    status: 308,
    headers: {
      // 用相对地址：force-static 下从请求构造绝对 URL 可能把构建期的 localhost 固化进 Location
      Location: "/icon.svg",
      "Cache-Control": "public, max-age=86400",
    },
  });
}
