import { NextResponse, type NextRequest } from "next/server";
import { buildCsp, cspDisabledReason, cspEnabled } from "./lib/csp";
import { isOversizedRequest } from "./lib/body-guard";

/**
 * Next 16 的 proxy（原 middleware）：
 * 1. 非法详情页 id 返回真正的 404，避免流式渲染下的软 404 被搜索引擎收录；
 * 2. 下发 nonce 型 CSP，Next 会把 nonce 注入框架脚本，JSON-LD 手动带。
 *    策略本身在 lib/csp.ts（纯函数，可被单测断言），开关由 cspEnabled() 决定：
 *    除 next dev 外一律强制启用（NODE_ENV 漏配也不再静默关闭 CSP）；
 *    next dev 关闭是因为 HMR 依赖 eval / 无 nonce 内联脚本。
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
  const reportOnly = process.env.CSP_REPORT_ONLY === "1";
  const header = reportOnly ? "Content-Security-Policy-Report-Only" : "Content-Security-Policy";
  res.headers.set(header, policy);
  // 拨测/审计要能区分「CSP 已强制」与「只上报」；探针口径由人另行收口，
  // 这里先给出可断言的机器信号，避免误配时外部完全看不出来。
  if (reportOnly) res.headers.set("x-csp-mode", "report-only");
  res.headers.set("Reporting-Endpoints", REPORTING_ENDPOINTS);
  return res;
}

export function proxy(req: NextRequest) {
  const { pathname } = req.nextUrl;
  const matched = /^\/p\/([^/]+)\/?$/.exec(pathname);

  // 请求体上限与 CSP 头都要在所有早退分支生效，先生成策略
  const nonce = crypto.randomUUID().replace(/-/g, "");
  // Nginx 会带 X-Forwarded-Proto；纯 HTTP 部署时不能下发 upgrade-insecure-requests，
  // 否则浏览器把静态资源升级到 443，443 未放行时页面会丢样式/脚本。
  // 多层代理可能给出 "https, http" 这类列表，取第一段并归一化再比较。
  const forwardedProto = (req.headers.get("x-forwarded-proto") ?? "")
    .split(",")[0]
    .trim()
    .toLowerCase();
  const isHttps = forwardedProto === "https" || req.nextUrl.protocol === "https:";
  const policy = buildCsp(nonce, {
    // 默认强制 Trusted Types；设 CSP_TRUSTED_TYPES=off 可只保留其余策略
    trustedTypes: process.env.CSP_TRUSTED_TYPES !== "off",
    // 旧浏览器兼容回退：只有显式开启才在 style-src 里加 unsafe-inline
    styleCompat: process.env.CSP_STYLE_COMPAT === "1",
    secure: isHttps,
  });

  // 判定逻辑在 lib/body-guard.ts（纯函数，可被单测直接断言），这里只负责早退并统一带头
  if (
    isOversizedRequest({
      method: req.method,
      pathname,
      contentLength: req.headers.get("content-length"),
      transferEncoding: req.headers.get("transfer-encoding"),
    })
  ) {
    return applyCspHeaders(new NextResponse("payload too large", { status: 413 }), policy);
  }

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
