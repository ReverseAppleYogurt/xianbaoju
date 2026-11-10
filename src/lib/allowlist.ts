/** 转链白名单：只允许跳转到这些平台域，防开放重定向 / SSRF */
const ALLOWED_HOSTS = [
  "jd.com",
  "3.cn",
  "taobao.com",
  "tmall.com",
  "tmall.hk",
  "pinduoduo.com",
  "yangkeduo.com",
  "icbc.com.cn",
  "ccb.com",
  "abchina.com",
  "boc.cn",
  "meituan.com",
  "dianping.com",
  "ele.me",
  "douyin.com",
  "vip.com",
  "weibo.com",
  "smzdm.com",
  "sspai.com",
  "tb.cn",
];

const MAX_URL_LEN = 2048;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
/** 推广/转链目标只走与协议匹配的默认端口，显式端口常用于钓鱼混淆/内网探测 */
const DEFAULT_PORT_BY_PROTOCOL = { "http:": "80", "https:": "443" } as const;
const HOSTNAME_RE = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/;

export function safeHost(raw: string): string {
  try {
    return new URL(raw).hostname.toLowerCase();
  } catch {
    return "";
  }
}

/**
 * 结构闸门 + 域名白名单，返回归一化后的 URL。
 *
 * 只比 hostname 后缀会放行 `https://evil@jd.com/`（userinfo 伪装）、
 * `https://jd.com:8080/`（任意端口）以及反斜杠/编码变体；调用方跳转时
 * 必须使用返回的 url.href，而不是数据库里的原始字符串。
 */
export function allowedExternalUrl(raw: string, extraHosts: string[] = []): URL | null {
  const value = String(raw ?? "");
  if (!value || value.length > MAX_URL_LEN || CONTROL_RE.test(value) || value.includes("\\"))
    return null;

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.username || url.password) return null;
  // 端口必须与协议匹配，`http://jd.com:443` 这类错配不该被当作正常推广链接
  const defaultPort =
    DEFAULT_PORT_BY_PROTOCOL[url.protocol as keyof typeof DEFAULT_PORT_BY_PROTOCOL];
  if (url.port && url.port !== defaultPort) return null;

  // 尾点是合法 FQDN 写法，去掉后再做 hostname 结构判定
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  // IP 字面量（含 IPv6、十进制写法）一律拒绝：转链目标没有直连 IP 的合法场景
  if (host.includes(":") || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return null;
  if (!host.includes(".") || !HOSTNAME_RE.test(host)) return null;

  const hosts = [...ALLOWED_HOSTS, ...extraHosts.map((h) => h.toLowerCase()).filter(Boolean)];
  return hosts.some((h) => host === h || host.endsWith(`.${h}`)) ? url : null;
}

export function isAllowedUrl(raw: string, extraHosts: string[] = []): boolean {
  return allowedExternalUrl(raw, extraHosts) !== null;
}
