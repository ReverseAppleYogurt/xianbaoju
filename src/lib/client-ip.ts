/**
 * 客户端 IP 解析（纯函数，不 import node: 内置模块）。
 *
 * 为什么单独抽一份：同一套采信规则要服务两种调用方——
 * - `src/lib/req.ts`：Server Action / Route Handler 里取限流键（async，走 next/headers）；
 * - `src/proxy.ts`：后台入口 IP 白名单（同步，直接用请求头）。
 * 保持纯字符串实现、不依赖 `net.isIP`：便于 node:test 直接断言，也让本模块不被运行时绑定；
 * Next 16 的 proxy 固定 Node.js runtime（见 proxy.ts:165），但纯函数口径无需随之改变。
 *
 * 采信规则：
 * - `cf-connecting-ip` / `x-real-ip` / `x-forwarded-for` 全是**可伪造的请求头**，
 *   只有在明确部署在可信反代之后（设置 `TRUST_PROXY=1` / `cloudflare` / `nginx`）时才采信单值头。
 * - 无论信任与否，取到的值都必须通过 IP 格式校验：否则攻击者每请求带一个随机字符串
 *   就能换一个限流桶，让登录/评论/搜索的限流全部失效。
 * - `TRUST_PROXY=left` 取 XFF 最左段（适用于会剥离并重写 XFF 的代理）；默认取最右段
 *   （反代用 `$proxy_add_x_forwarded_for` 追加真实 IP，左侧可被客户端伪造）。
 * - 拿不到可用 IP 时退回 `"local"`（单桶）。登录等敏感入口会额外叠一层全局限流，
 *   避免「所有人共用一个桶」被一个人打满。
 */

const IPV4_RE =
  /^(?:(?:25[0-5]|2[0-4]\d|1\d{2}|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d{2}|[1-9]?\d)$/;

function isIpv6(value: string): boolean {
  if (!value.includes(":")) return false;
  const [addr, zone] = value.split("%");
  // zone id（fe80::1%eth0）只允许常见字符；其余部分必须是合法分组
  if (zone !== undefined && !/^[0-9A-Za-z._-]+$/.test(zone)) return false;
  if (!addr || addr.includes(":::")) return false;

  const halves = addr.split("::");
  if (halves.length > 2) return false;
  const groups = [
    ...(halves[0] ? halves[0].split(":") : []),
    ...(halves.length === 2 && halves[1] ? halves[1].split(":") : []),
  ];
  if (!groups.every((g) => /^[0-9a-f]{1,4}$/i.test(g))) return false;
  // "::" 至少代表一个被压缩的 0 组
  if (halves.length === 2) return groups.length <= 7;
  return groups.length === 8;
}

/** IPv4 / IPv6 字面量校验（不含 IPv4-mapped IPv6 形式，够用且不会误放行随机字符串） */
export function isIpAddress(value: string): boolean {
  if (!value) return false;
  if (IPV4_RE.test(value)) return true;
  return isIpv6(value);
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
    if (isIpAddress(candidate)) return candidate;
  }
  return null;
}

function trustProxy(): string {
  return (process.env.TRUST_PROXY ?? "").trim().toLowerCase();
}

/**
 * @param trust 覆盖 `TRUST_PROXY`（仅供单测注入；生产走默认值读取环境变量）
 */
export function clientIpFromHeaders(h: Headers, trust: string = trustProxy()): string {
  const mode = trust.trim().toLowerCase();
  const trustSingleHeader = Boolean(mode) && mode !== "0" && mode !== "left";

  if (trustSingleHeader) {
    // CF-Connecting-IP 由 Cloudflare 注入；nginx 模板并不覆盖它，客户端可原样伪造。
    // 只有部署方明确声明 TRUST_PROXY=cloudflare 时才采信，否则一律忽略。
    if (mode === "cloudflare") {
      const cf = pickIp(h.get("cf-connecting-ip"), true);
      if (cf) return cf;
    }

    // x-real-ip 只有在反代明确会用 $remote_addr 覆盖它时才可信。
    // TRUST_PROXY=nginx 时由 deploy/nginx.conf 重写；generic "1" 不采信该头
    // （客户端可原样伪造，每请求换一个合法 IP 就能让所有 per-IP 限流失效）。
    if (mode === "nginx") {
      const real = pickIp(h.get("x-real-ip"), true);
      if (real) return real;
    }
  }

  // 未显式声明可信反代（TRUST_PROXY 为空 / "0"）时一律不采信 XFF：
  // 否则攻击者每个请求换一个 X-Forwarded-For 就能换一个限流桶，
  // 登录、评论、搜索、采集接口的限流全部失效。
  if (!mode || mode === "0") return "local";

  const fromLeft = mode === "left";
  const xff = pickIp(h.get("x-forwarded-for"), fromLeft);
  if (xff) return xff;

  return "local";
}
