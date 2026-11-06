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

export function safeHost(raw: string): string {
  try {
    return new URL(raw).hostname.toLowerCase();
  } catch {
    return "";
  }
}

export function isAllowedUrl(raw: string, extraHosts: string[] = []): boolean {
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    const host = url.hostname.toLowerCase();
    const hosts = [...ALLOWED_HOSTS, ...extraHosts.map((h) => h.toLowerCase()).filter(Boolean)];
    return hosts.some((h) => host === h || host.endsWith(`.${h}`));
  } catch {
    return false;
  }
}
