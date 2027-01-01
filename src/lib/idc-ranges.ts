/**
 * 云厂商 / IDC 网段标记（2027-01-01）——只标记、不封禁。
 *
 * 为什么不用在线 ASN 查询：站点要求离线可复现、零外部数据源依赖、不新增运行时依赖，
 * 且运行时按 IP 查外部服务会把访客 IP 泄露给第三方。这里用一份人工维护的高置信 CIDR 清单，
 * 覆盖实测中反复出现的腾讯云/阿里云等机房段；未命中一律按普通来源处理（宁可少标不误标）。
 *
 * 用途：proxy 在写 pageview 时把机房来源的 extra 标为 "idc"；后台「交互真人 UV」把
 * 机房来源的访客单独计数/排除，不拦截、不降权访问。清单非穷尽，更新时同步 tests。
 */

export type IdcRange = { cidr: string; provider: string };

export const IDC_RANGES: ReadonlyArray<IdcRange> = [
  // 腾讯云（实测样本 81.71.98.* / 129.204.* / 43.139.* / 106.52.* / 118.89.* / 140.143.* / 42.194.* / 183.60.*）
  { cidr: "43.139.0.0/16", provider: "tencent-cloud" },
  { cidr: "81.71.0.0/16", provider: "tencent-cloud" },
  { cidr: "129.204.0.0/16", provider: "tencent-cloud" },
  { cidr: "106.52.0.0/14", provider: "tencent-cloud" },
  { cidr: "118.89.0.0/16", provider: "tencent-cloud" },
  { cidr: "140.143.0.0/16", provider: "tencent-cloud" },
  { cidr: "42.194.0.0/16", provider: "tencent-cloud" },
  { cidr: "183.60.0.0/14", provider: "tencent-cloud" },
  { cidr: "123.207.0.0/16", provider: "tencent-cloud" },
  { cidr: "182.254.0.0/16", provider: "tencent-cloud" },
  { cidr: "119.29.0.0/16", provider: "tencent-cloud" },
  { cidr: "49.232.0.0/16", provider: "tencent-cloud" },
  { cidr: "132.232.0.0/16", provider: "tencent-cloud" },
  // 阿里云
  { cidr: "47.92.0.0/14", provider: "aliyun" },
  { cidr: "47.96.0.0/13", provider: "aliyun" },
  { cidr: "47.104.0.0/13", provider: "aliyun" },
  { cidr: "47.112.0.0/12", provider: "aliyun" },
  { cidr: "120.24.0.0/14", provider: "aliyun" },
  { cidr: "121.40.0.0/14", provider: "aliyun" },
  // 海外常见云 / 机房（用于识别跨境代理池出口）
  { cidr: "104.131.0.0/16", provider: "digitalocean" },
  { cidr: "134.209.0.0/16", provider: "digitalocean" },
  { cidr: "159.89.0.0/16", provider: "digitalocean" },
  { cidr: "165.227.0.0/16", provider: "digitalocean" },
  { cidr: "167.99.0.0/16", provider: "digitalocean" },
  { cidr: "174.138.0.0/16", provider: "digitalocean" },
  { cidr: "178.128.0.0/16", provider: "digitalocean" },
  { cidr: "188.166.0.0/16", provider: "digitalocean" },
  { cidr: "206.189.0.0/16", provider: "digitalocean" },
  { cidr: "68.183.0.0/16", provider: "digitalocean" },
  { cidr: "45.32.0.0/16", provider: "vultr" },
  { cidr: "45.63.0.0/16", provider: "vultr" },
  { cidr: "45.76.0.0/16", provider: "vultr" },
  { cidr: "45.77.0.0/16", provider: "vultr" },
  { cidr: "108.61.0.0/16", provider: "vultr" },
  { cidr: "149.28.0.0/16", provider: "vultr" },
  { cidr: "95.179.0.0/16", provider: "vultr" },
  { cidr: "136.244.0.0/16", provider: "vultr" },
  { cidr: "144.202.0.0/16", provider: "vultr" },
  { cidr: "207.246.0.0/16", provider: "vultr" },
  { cidr: "66.42.0.0/16", provider: "vultr" },
  { cidr: "5.9.0.0/16", provider: "hetzner" },
  { cidr: "78.46.0.0/15", provider: "hetzner" },
  { cidr: "88.99.0.0/16", provider: "hetzner" },
  { cidr: "116.202.0.0/16", provider: "hetzner" },
  { cidr: "138.201.0.0/16", provider: "hetzner" },
  { cidr: "144.76.0.0/16", provider: "hetzner" },
  { cidr: "176.9.0.0/16", provider: "hetzner" },
  { cidr: "195.201.0.0/16", provider: "hetzner" },
  { cidr: "34.64.0.0/10", provider: "google-cloud" },
  { cidr: "34.128.0.0/10", provider: "google-cloud" },
  { cidr: "35.184.0.0/13", provider: "google-cloud" },
  { cidr: "35.192.0.0/12", provider: "google-cloud" },
  { cidr: "35.208.0.0/12", provider: "google-cloud" },
  { cidr: "35.224.0.0/12", provider: "google-cloud" },
  { cidr: "35.240.0.0/13", provider: "google-cloud" },
];

function parseIpv4(ip: string): number | null {
  const value = (ip ?? "").trim();
  if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(value)) return null;
  const parts = value.split(".").map((p) => Number(p));
  if (parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) return null;
  return (((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0) as number;
}

type ParsedCidr = { network: number; mask: number; provider: string };

const PARSED: ReadonlyArray<ParsedCidr> = IDC_RANGES.flatMap(({ cidr, provider }) => {
  const [addr, bitsRaw] = cidr.split("/");
  const base = parseIpv4(addr);
  const bits = Number(bitsRaw);
  if (base === null || !Number.isInteger(bits) || bits < 0 || bits > 32) return [];
  const mask = bits === 0 ? 0 : bits === 32 ? 0xffffffff : (0xffffffff << (32 - bits)) >>> 0;
  return [{ network: (base & mask) >>> 0, mask, provider }];
});

/** 命中机房/云厂商段时返回 provider 短名，否则返回空串；IPv6 / 非法输入返回空串。 */
export function idcProviderOf(ip: string | null | undefined): string {
  const addr = parseIpv4(ip ?? "");
  if (addr === null) return "";
  for (const entry of PARSED) {
    if ((addr & entry.mask) >>> 0 === entry.network) return entry.provider;
  }
  return "";
}

export function isIdcIp(ip: string | null | undefined): boolean {
  return idcProviderOf(ip) !== "";
}
