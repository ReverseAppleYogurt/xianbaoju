/**
 * Cookie 的 `Secure` 判定（纯函数，便于单测）。
 *
 * 背景：本项目生产长期是纯 http（443 未监听、备案未下）。早期把 `secure` 写死成
 * `NODE_ENV === "production"`，浏览器会直接丢弃带 Secure 的 Set-Cookie，
 * 表现为「验证码填对了但一直是未登录」。正确口径是**跟随本次请求的真实协议**：
 * nginx 用 `$scheme` 覆盖 `x-forwarded-proto`，客户端伪造无效（容器只监听 127.0.0.1）。
 *
 * 没有该头（本机直连、脚本调用）时退回 NODE_ENV 判断，保持原有行为。
 * 注意：http 下 Cookie 是明文传输，这只是让部署可用，不等于安全。
 */
export function resolveCookieSecure(
  protoHeader: string | null | undefined,
  nodeEnv: string | undefined
): boolean {
  const proto = String(protoHeader ?? "")
    .split(",")[0]
    .trim()
    .toLowerCase();
  if (proto === "https") return true;
  if (proto === "http") return false;
  return nodeEnv === "production";
}
