import { NextResponse, type NextRequest } from "next/server";
import { buildCsp, cspDisabledReason, cspEnabled } from "./lib/csp";

/**
 * Next 16 的 proxy（原 middleware）：
 * 1. 非法详情页 id 返回真正的 404，避免流式渲染下的软 404 被搜索引擎收录；
 * 2. 下发 nonce 型 CSP，Next 会把 nonce 注入框架脚本，JSON-LD 手动带。
 *    策略本身在 lib/csp.ts（纯函数，可被单测断言），开关由 cspEnabled() 决定：
 *    生产强制启用；next dev 一律关闭（HMR 依赖 eval / 无 nonce 内联脚本）；
 *    非开发态 NODE_ENV 误配时可用 CSP_ENFORCE=1 兜底。
 */

const POST_ID_RE = /^[1-9]\d{0,9}$/;
const REPORTING_ENDPOINTS = 'csp-endpoint="/api/csp-report"';

function applyCspHeaders(res: NextResponse, policy: string): NextResponse {
  const reason = cspDisabledReason();
  if (reason) {
    // 不静默 fail-open：部署自检与契约测试都能断言这个头
    res.headers.set("x-csp-disabled", reason);
    return res;
  }
  res.headers.set("Content-Security-Policy", policy);
  res.headers.set("Reporting-Endpoints", REPORTING_ENDPOINTS);
  return res;
}

export function proxy(req: NextRequest) {
  const { pathname } = req.nextUrl;
  const matched = /^\/p\/([^/]+)\/?$/.exec(pathname);

  const nonce = crypto.randomUUID().replace(/-/g, "");
  const policy = buildCsp(nonce, {
    trustedTypes:
      (process.env.NEXT_PUBLIC_CSP_TRUSTED_TYPES || process.env.CSP_TRUSTED_TYPES) === "enforce",
  });
  const enabled = cspEnabled();

  // Next 会从请求头的 CSP 里取 nonce 并注入自己的脚本；响应头再下发同一份策略
  const requestHeaders = new Headers(req.headers);
  requestHeaders.set("x-nonce", nonce);
  if (enabled) {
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
    return applyCspHeaders(res, policy);
  }

  const res = NextResponse.next({ request: { headers: requestHeaders } });
  return applyCspHeaders(res, policy);
}

/** 只跳过静态产物，所有 HTML/接口路由统一带 CSP 与 nonce */
export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico|icon.svg).*)"],
};
