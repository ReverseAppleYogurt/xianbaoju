import net from "node:net";

const PRIVATE_V4: [RegExp, string][] = [
  [/^10\./, "10/8"],
  [/^127\./, "127/8"],
  [/^169\.254\./, "link-local"],
  [/^192\.168\./, "192.168/16"],
  [/^172\.(1[6-9]|2\d|3[01])\./, "172.16/12"],
  [/^0\./, "0/8"],
  // CGNAT：云厂商常把内网服务放在这一段
  [/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./, "100.64/10"],
  [/^192\.0\.0\./, "192.0.0/24"],
  [/^198\.(1[89])\./, "198.18/15"],
  [/^(22[4-9]|2[3-9]\d|25[0-5])\./, "multicast/reserved"],
];

/** `[::1]` 这种带方括号的形式先脱掉方括号再判断 */
function normalizeHost(hostname: string): string {
  return hostname.replace(/^\[/, "").replace(/\]$/, "").toLowerCase();
}

function isPrivateIPv6(host: string): boolean {
  if (host === "::1" || host === "::") return true;
  // 唯一本地地址 / 链路本地
  if (host.startsWith("fc") || host.startsWith("fd") || host.startsWith("fe80")) return true;
  // IPv4-mapped（::ffff:127.0.0.1 与 ::ffff:7f00:1 两种写法）：采集源用不到，一律拒绝
  if (host.startsWith("::ffff:")) return true;
  return false;
}

/**
 * 采集源地址校验：禁止指向内网/本机/元数据服务，防 SSRF。
 * 管理员确实要抓本地测试源时，显式设置 ALLOW_PRIVATE_SOURCES=1。
 *
 * 注意：这是**字符串层面**的第一道闸。真正的防护还需要在请求时对 DNS 解析结果复查，
 * 并用 `redirect: "manual"` 逐跳校验（见 `assertPublicUrlDeep` 与 fetchers 的用法）。
 */
export function assertPublicUrl(
  raw: string,
  allowPrivate = process.env.ALLOW_PRIVATE_SOURCES === "1"
): void {
  if (allowPrivate) return;

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("地址不合法");
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("只支持 http/https");
  }
  if (url.username || url.password) {
    throw new Error("地址不允许携带账号密码");
  }

  const host = normalizeHost(url.hostname);
  if (host === "localhost" || host.endsWith(".localhost")) {
    throw new Error("不允许指向本机地址");
  }
  if (net.isIP(host) === 4 && PRIVATE_V4.some(([re]) => re.test(host))) {
    throw new Error("不允许指向内网地址");
  }
  if (net.isIP(host) === 6 && isPrivateIPv6(host)) {
    throw new Error("不允许指向内网 IPv6 地址");
  }
}

/**
 * 在字符串校验之外再做一次 DNS 解析复查：
 * `http://attacker.com` 的 A 记录指向 127.0.0.1 时，纯字符串判断是拦不住的。
 */
export async function assertPublicUrlDeep(
  raw: string,
  allowPrivate = process.env.ALLOW_PRIVATE_SOURCES === "1"
): Promise<void> {
  assertPublicUrl(raw, allowPrivate);
  if (allowPrivate) return;

  const url = new URL(raw);
  const host = normalizeHost(url.hostname);
  if (net.isIP(host)) return; // 已经是 IP，上面校验过

  const dns = await import("node:dns/promises");
  // 走 default（同一个 CJS 导出对象）而不是 ESM namespace 的独立绑定：
  // 回归测试用 node:test 的 mock.method 替换 lookup 时能真实生效。
  const results = await dns.default.lookup(host, { all: true, verbatim: true });
  for (const { address } of results) {
    if (net.isIP(address) === 4 && PRIVATE_V4.some(([re]) => re.test(address))) {
      throw new Error(`域名解析到内网地址：${address}`);
    }
    if (net.isIP(address) === 6 && isPrivateIPv6(address.toLowerCase())) {
      throw new Error(`域名解析到内网 IPv6 地址：${address}`);
    }
  }
}
