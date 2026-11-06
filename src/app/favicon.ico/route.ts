/**
 * 浏览器默认会探测 /favicon.ico。
 * 我们只有 app/icon.svg，这里做一次永久跳转，避免控制台出现 404。
 */
export const dynamic = "force-static";

export function GET(request: Request) {
  return new Response(null, {
    status: 308,
    headers: {
      Location: new URL("/icon.svg", request.url).toString(),
      "Cache-Control": "public, max-age=86400",
    },
  });
}
