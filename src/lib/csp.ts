/**
 * CSP 策略做成纯函数，才能被单测直接断言（原先把策略内联在 proxy.ts 里，
 * 只能靠人工 curl 看响应头）。nonce 仍由 proxy 每请求生成。
 */
export function cspEnabled(
  env: { NODE_ENV?: string; CSP_ENFORCE?: string } = process.env
): boolean {
  // Next dev 的 HMR 依赖 eval / 无 nonce 的内联脚本，严格 CSP 会让开发态白屏：
  // development 一律不下发，即便显式设了 CSP_ENFORCE=1。
  if (env.NODE_ENV === "development") return false;
  // 生产强制；非开发态却 NODE_ENV 误配时，可用 CSP_ENFORCE=1 兜底（仅限 next start 类构建）。
  return env.NODE_ENV === "production" || env.CSP_ENFORCE === "1";
}

/** 未启用 CSP 时给出可断言的原因，避免「静默 fail-open」无人察觉 */
export function cspDisabledReason(
  env: { NODE_ENV?: string; CSP_ENFORCE?: string } = process.env
): string | null {
  if (cspEnabled(env)) return null;
  return env.NODE_ENV === "development" ? "dev-hmr" : "not-production";
}

export function buildCsp(
  nonce: string,
  opts: { trustedTypes?: boolean; styleCompat?: boolean } = {}
): string {
  // Trusted Types 与 Next 16 的 bootstrap / RSC flight 兼容性尚未验证：
  // 默认关闭，部署方设 CSP_TRUSTED_TYPES=enforce 后灰度，失败即回退。
  const trustedTypes = opts.trustedTypes ?? false;
  // 旧浏览器（不支持 style-src-elem/attr）需要 style-src 里的 unsafe-inline 回退，
  // 默认关闭代表「只认 CSP3 细分」；部署方确认用户浏览器较旧时再显式打开。
  const styleCompat = opts.styleCompat ?? false;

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
    "upgrade-insecure-requests",
  ];
  if (trustedTypes) {
    directives.push("require-trusted-types-for 'script'", "trusted-types default");
  }
  return directives.join("; ");
}
