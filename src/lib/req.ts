import net from "node:net";
import { headers } from "next/headers";

/**
 * 取客户端 IP（用于限流键）。
 *
 * 安全说明：
 * - `cf-connecting-ip` / `x-real-ip` / `x-forwarded-for` 全是**可伪造的请求头**，
 *   只有在明确部署在可信反代之后（设置 `TRUST_PROXY=1` / `cloudflare` / `nginx`）时才采信单值头。
 * - 无论信任与否，取到的值都必须通过 IP 格式校验：否则攻击者每请求带一个随机字符串
 *   就能换一个限流桶，让登录/评论/搜索的限流全部失效。
 * - `TRUST_PROXY=left` 取 XFF 最左段（适用于会剥离并重写 XFF 的代理）；默认取最右段
 *   （反代用 `$proxy_add_x_forwarded_for` 追加真实 IP，左侧可被客户端伪造）。
 * - 拿不到可用 IP 时退回 `"local"`（单桶）。登录等敏感入口会额外叠一层全局限流，
 *   避免「所有人共用一个桶」被一个人打满。
 */
function trustProxy(): string {
  return (process.env.TRUST_PROXY ?? "").trim().toLowerCase();
}

/** 从逗号分隔的头部里按方向挑第一个合法 IP */
function pickIp(raw: string | null, fromLeft: boolean): string | null {
  if (!raw) return null;
  const parts = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (!parts.length) return null;

  const ordered = fromLeft ? parts : [...parts].reverse();
  for (const candidate of ordered) {
    if (net.isIP(candidate) === 4 || net.isIP(candidate) === 6) return candidate;
  }
  return null;
}

export async function clientIp(): Promise<string> {
  const h = await headers();
  const trust = trustProxy();
  const trustSingleHeader = Boolean(trust) && trust !== "0" && trust !== "left";

  if (trustSingleHeader) {
    // CF-Connecting-IP 由 Cloudflare 注入；nginx 模板并不覆盖它，客户端可原样伪造。
    // 只有部署方明确声明 TRUST_PROXY=cloudflare 时才采信，否则一律忽略。
    if (trust === "cloudflare") {
      const cf = pickIp(h.get("cf-connecting-ip"), true);
      if (cf) return cf;
    }

    // x-real-ip 只有在反代明确会用 $remote_addr 覆盖它时才可信。
    // TRUST_PROXY=1 常见于 Caddy / 直连 / 自建网关，客户端可原样伪造该头，
    // 每个请求换一个合法 IP 就能让所有 per-IP 限流失效（deploy/nginx.conf 会重写它）。
    if (trust === "nginx") {
      const real = pickIp(h.get("x-real-ip"), true);
      if (real) return real;
    }
  }

  // 未显式声明可信反代（TRUST_PROXY 为空 / "0"）时一律不采信 XFF：
  // 否则攻击者每个请求换一个 X-Forwarded-For 就能换一个限流桶，
  // 登录、评论、搜索、采集接口的限流全部失效。
  if (!trust || trust === "0") return "local";

  const fromLeft = trust === "left";
  const xff = pickIp(h.get("x-forwarded-for"), fromLeft);
  if (xff) return xff;

  return "local";
}
