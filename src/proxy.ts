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
  // 灰度：新增第三方脚本时先用 Report-Only 观测，不直接阻断页面
  const header =
    process.env.CSP_REPORT_ONLY === "1"
      ? "Content-Security-Policy-Report-Only"
      : "Content-Security-Policy";
  res.headers.set(header, policy);
  res.headers.set("Reporting-Endpoints", REPORTING_ENDPOINTS);
  return res;
}

export function proxy(req: NextRequest) {
  const { pathname } = req.nextUrl;
  const matched = /^\/p\/([^/]+)\/?$/.exec(pathname);

  // 应用层请求体兜底：nginx 已限 2m，这里防止直连 3000 时无上限
  const method = req.method.toUpperCase();
  if (
    (method === "POST" || method === "PUT" || method === "PATCH") &&
    Number(req.headers.get("content-length") ?? 0) > 2 * 1024 * 1024
  ) {
    return new NextResponse("payload too large", { status: 413 });
  }

  const nonce = crypto.randomUUID().replace(/-/g, "");
  const policy = buildCsp(nonce, {
    // 与 Next 16 的 RSC/框架脚本兼容性尚未验证：默认不强制，需显式设 CSP_TRUSTED_TYPES=enforce 灰度
    trustedTypes: process.env.CSP_TRUSTED_TYPES === "enforce",
    // 旧浏览器兼容回退：只有显式开启才在 style-src 里加 unsafe-inline
    styleCompat: process.env.CSP_STYLE_COMPAT === "1",
  });
  const enabled = cspEnabled();

  // Next 会从请求头的 CSP 里取 nonce 并注入自己的脚本；响应头再下发同一份策略
  const requestHeaders = new Headers(req.headers);
  requestHeaders.set("x-nonce", nonce);
  if (enabled) {
    // 请求头固定用 enforce 名称：Next 只从这段 CSP 里提取 nonce 注入框架脚本。
    // Report-Only 只影响响应头（是否阻断），不能改请求头名，否则框架脚本会缺 nonce。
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
