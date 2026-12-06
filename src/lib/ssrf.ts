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
  // IPv6 zone id（fe80::1%eth0）不属于地址本身，不剥掉会让 net.isIP 返回 0、整段 IP 判定被跳过
  return hostname.replace(/^\[/, "").replace(/\]$/, "").split("%")[0].toLowerCase();
}

/** 把 IPv6 展开为 8 个 16 位组，兼容 `::` 压缩与嵌入式 IPv4；解析失败返回 null */
function parseIPv6(host: string): number[] | null {
  let text = host.toLowerCase().split("%")[0];
  const v4 = /(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text);
  if (v4) {
    const octets = v4.slice(1).map(Number);
    if (octets.some((n) => n > 255)) return null;
    text =
      text.slice(0, v4.index) +
      ((octets[0] << 8) | octets[1]).toString(16) +
      ":" +
      ((octets[2] << 8) | octets[3]).toString(16);
  }

  const halves = text.split("::");
  if (halves.length > 2) return null;
  const parsePart = (part: string): number[] | null => {
    if (!part) return [];
    const groups: number[] = [];
    for (const piece of part.split(":")) {
      if (!/^[0-9a-f]{1,4}$/.test(piece)) return null;
      groups.push(parseInt(piece, 16));
    }
    return groups;
  };
  const left = parsePart(halves[0]);
  const right = halves.length === 2 ? parsePart(halves[1]) : [];
  if (!left || !right) return null;

  if (halves.length === 1) return [...left, ...right].length === 8 ? [...left, ...right] : null;
  const missing = 8 - left.length - right.length;
  if (missing < 0) return null;
  return [...left, ...Array<number>(missing).fill(0), ...right];
}

/**
 * 前缀字符串匹配挡不住展开写法：`0:0:0:0:0:0:0:1` 与
 * `0:0:0:0:0:ffff:7f00:1` 都不以 `::1` / `::ffff:` 开头。
 * 这里按归一化后的地址段判定，解析失败一律按内网处理（fail-closed）。
 */
function isPrivateIPv6(host: string): boolean {
  const g = parseIPv6(host);
  if (!g) return true;
  const loopback = g.slice(0, 7).every((v) => v === 0) && g[7] === 1;
  const unspecified = g.every((v) => v === 0);
  const uniqueLocal = (g[0] & 0xfe00) === 0xfc00;
  const linkLocal = (g[0] & 0xffc0) === 0xfe80;
  if (loopback || unspecified || uniqueLocal || linkLocal) return true;

  // 后 32 位是嵌入的 IPv4：::127.0.0.1（compatible）、::ffff:127.0.0.1（mapped）、
  // ::ffff:0:127.0.0.1（SIIT）与 NAT64 64:ff9b::/96 都要按 IPv4 网段再判一次；
  // 公网嵌入地址（::ffff:8.8.8.8）则正常放行，避免一刀切误杀。
  const embeddedV4 =
    g[0] === 0 &&
    g[1] === 0 &&
    g[2] === 0 &&
    g[3] === 0 &&
    (g[4] === 0 || g[4] === 0xffff) &&
    (g[5] === 0 || g[5] === 0xffff);
  const nat64 = g[0] === 0x0064 && g[1] === 0xff9b && g.slice(2, 6).every((v) => v === 0);
  if (embeddedV4 || nat64) {
    const ipv4 = `${(g[6] >>> 8) & 0xff}.${g[6] & 0xff}.${(g[7] >>> 8) & 0xff}.${g[7] & 0xff}`;
    if (PRIVATE_V4.some(([re]) => re.test(ipv4))) return true;
  }
  return false;
}

/**
 * 仅采集入口可显式读取 ALLOW_PRIVATE_SOURCES=1，用于本地测试源。
 * 其它出站口（推送、短链、联盟、图片、评论同步）必须保持默认 false：
 * 一个管理开关不能把整个进程的 SSRF 校验一起关掉。
 */
export function allowPrivateSourcesForIngest(): boolean {
  return process.env.ALLOW_PRIVATE_SOURCES === "1";
}

/**
 * 地址校验：默认禁止指向内网/本机/元数据服务，防 SSRF。
 * 注意：这是**字符串层面**的第一道闸。真正的防护还需要在请求时对 DNS 解析结果复查，
 * 并用 `redirect: "manual"` 逐跳校验（见 `assertPublicUrlDeep` 与 fetchers 的用法）。
 */
export function assertPublicUrl(raw: string, allowPrivate = false): void {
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
  allowPrivate = false,
  opts: { rejectNonDefaultPort?: boolean } = {}
): Promise<void> {
  assertPublicUrl(raw, allowPrivate);
  if (allowPrivate) return;

  const url = new URL(raw);
  // 端口收紧只由「跟随不可信重定向」的调用点开启。图片 CDN、联盟网关与
  // 自定义端口采集源都是合法带端口场景，统一拒绝会把它们打成 502 / 转链零产出。
  if (opts.rejectNonDefaultPort && url.port && url.port !== "80" && url.port !== "443") {
    throw new Error("不允许非标准端口");
  }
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
