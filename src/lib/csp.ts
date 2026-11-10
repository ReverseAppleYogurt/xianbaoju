/**
 * CSP 策略做成纯函数，才能被单测直接断言（原先把策略内联在 proxy.ts 里，
 * 只能靠人工 curl 看响应头）。nonce 仍由 proxy 每请求生成。
 */
export function cspEnabled(
  env: { NODE_ENV?: string; CSP_ENFORCE?: string } = process.env
): boolean {
  // Next dev 的 HMR 依赖 eval / 无 nonce 的内联脚本，严格 CSP 会让开发态白屏。
  // 除此之外一律强制（含 NODE_ENV 漏配 / standalone）；CSP_ENFORCE 已无必要，
  // 保留参数只为兼容旧部署脚本与探针的调用签名。
  return env.NODE_ENV !== "development";
}

/** 未启用 CSP 时给出可断言的原因，避免「静默 fail-open」无人察觉 */
export function cspDisabledReason(
  env: { NODE_ENV?: string; CSP_ENFORCE?: string } = process.env
): string | null {
  return cspEnabled(env) ? null : "dev-hmr";
}

export function buildCsp(
  nonce: string,
  opts: { trustedTypes?: boolean; styleCompat?: boolean; secure?: boolean } = {}
): string {
  // Trusted Types 默认强制；实测若与框架冲突，可设 CSP_TRUSTED_TYPES=off 回退。
  const trustedTypes = opts.trustedTypes ?? true;
  // 旧浏览器（不支持 style-src-elem/attr）需要 style-src 里的 unsafe-inline 回退，
  // 默认关闭代表「只认 CSP3 细分」；部署方确认用户浏览器较旧时再显式打开。
  const styleCompat = opts.styleCompat ?? false;
  // 只有 HTTPS 请求才升级子资源。纯 HTTP 部署（备案未下来、只能用 IP 访问）时若
  // 下发 upgrade-insecure-requests，浏览器会把 /_next/static 下的 CSS/JS 升级到 443，
  // 443 未就绪时整站就变成无样式的裸 HTML。
  const secure = opts.secure ?? true;

  const directives = [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'`,
    // CSP3 细分：<style> 元素必须同源（不再允许内联 <style> 注入），
    // style 属性单独放行（React 的 style={{...}} 依赖它）。
    `style-src 'self'${styleCompat ? " 'unsafe-inline'" : ""}`,
    "style-src-elem 'self'",
    "style-src-attr 'unsafe-inline'",
    // 所有外链图片改走同源 /api/img 代理，浏览器侧不再需要放通任意 HTTPS 主机。
    // 这样既不会因 optimizer 白名单漏登记而破图，也关掉了 <img> 外带通道。
    "img-src 'self' data:",
    "font-src 'self' data:",
    "connect-src 'self'",
    "media-src 'self'",
    "manifest-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'self'",
    // 被拦下来的注入尝试要能观测到：老浏览器走 report-uri，新浏览器走 report-to
    "report-uri /api/csp-report",
    "report-to csp-endpoint",
  ];
  if (secure) directives.push("upgrade-insecure-requests");
  if (trustedTypes) {
    directives.push("require-trusted-types-for 'script'", "trusted-types default");
  }
  return directives.join("; ");
}
