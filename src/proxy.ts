import { NextResponse, type NextRequest } from "next/server";

/**
 * Next 16 的 proxy（原 middleware）：
 * 1. 非法详情页 id 返回真正的 404，避免流式渲染下的软 404 被搜索引擎收录；
 * 2. 生产环境下发 nonce 型 CSP，Next 会把 nonce 注入框架脚本，JSON-LD 手动带。
 */

const POST_ID_RE = /^[1-9]\d{0,9}$/;

function csp(nonce: string): string {
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'`,
    // 站点大量使用 React style 属性与主题变量，必须允许内联样式；脚本不允许
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: https:",
    "font-src 'self' data:",
    "connect-src 'self'",
    "media-src 'self' https:",
    "manifest-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'self'",
    "upgrade-insecure-requests",
  ].join("; ");
}

export function proxy(req: NextRequest) {
  const { pathname } = req.nextUrl;
  const matched = /^\/p\/([^/]+)\/?$/.exec(pathname);

  const nonce = crypto.randomUUID().replace(/-/g, "");
  const policy = csp(nonce);

  // Next 会从请求头的 CSP 里取 nonce 并注入自己的脚本；响应头再下发同一份策略
  const requestHeaders = new Headers(req.headers);
  requestHeaders.set("x-nonce", nonce);
  if (process.env.NODE_ENV === "production") {
    requestHeaders.set("Content-Security-Policy", policy);
  }

  if (matched && !POST_ID_RE.test(matched[1])) {
    const url = req.nextUrl.clone();
    url.pathname = "/_not-found";
    url.search = "";
    const res = NextResponse.rewrite(url, {
      status: 404,
      request: { headers: requestHeaders },
    });
    if (process.env.NODE_ENV === "production") {
      res.headers.set("Content-Security-Policy", policy);
    }
    return res;
  }

  const res = NextResponse.next({ request: { headers: requestHeaders } });
  if (process.env.NODE_ENV === "production") {
    res.headers.set("Content-Security-Policy", policy);
  }
  return res;
}

/** 只跳过静态产物，所有 HTML/接口路由统一带 CSP 与 nonce */
export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico|icon.svg).*)"],
};
