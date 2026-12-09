import { isIpAddress } from "./client-ip.ts";

/**
 * 后台入口闸门（纯函数，可单测）。
 *
 * 目标：后台只对管理员可达。前台的「后台管理」链接已移除，本模块再加一层网络收敛——
 * `ADMIN_GATE_ENABLED` 未设置时沿用旧行为：`ADMIN_ALLOWED_IPS` 有有效条目才启用；
 * 显式关闭时即使白名单有值也放行；显式开启但白名单为空/无合法条目时全部阻断。
 * 命中之外的来源访问 `/admin*` 一律按「页面不存在」处理（由 proxy 重写成 404），
 * 连登录页都看不到。
 *
 * 判定顺序：
 * 1. 不是 /admin 路径 → 放行；
 * 2. `ADMIN_GATE_ENABLED` 显式关闭 → 放行，不改变白名单（它仍用于统计排除）；
 * 3. 开关未设置且白名单关闭（空 / 0 / off / none / false）→ 放行，保持旧行为；
 * 4. 拿不到可信 IP（未配 TRUST_PROXY，`clientIpFromHeaders` 返回 "local"）→ 放行，
 *    否则会把管理员一起锁在门外，且此时白名单本身无从判定；
 * 5. 显式开启但白名单没有合法条目 → 全部阻断，宁可自锁也不放行；
 * 6. 命中白名单 → 放行；未命中 → 阻断（404）。
 *
 * 边界（必须如实记录）：
 * - 这是**网络层收敛**，不是身份认证。真正的门锁仍是 ADMIN_PASSWORD + 会话签名；
 *   口令一旦泄露，白名单内的机器仍可登录。
 * - `ADMIN_ALLOWED_IPS` 同时用于管理员来源的统计/点击排除；关闭 HTTP 闸门不等于
 *   清空白名单，生产应保留白名单并只把 `ADMIN_GATE_ENABLED` 设为 off。
 * - IPv4 CIDR 支持，IPv6 只支持精确地址（IPv6 网段请交给 nginx / 云防火墙）。
 * - 配置错（例如本机 IP 变了）会把自己一起挡住：改环境变量并重启进程即可恢复。
 */
export type AdminAllowList = {
  enabled: boolean;
  exact: string[];
  cidrs: Array<{ network: number; bits: number }>;
};

const OFF_VALUES = new Set(["", "0", "off", "false", "none"]);
const GATE_ON_VALUES = new Set(["1", "on", "true", "yes"]);
const GATE_OFF_VALUES = new Set(["0", "off", "false", "none"]);

/**
 * 解析独立闸门开关：`null` 表示未设置（沿用旧行为），`true/false` 表示显式开关。
 * 空值与未知值都回退为 null，避免拼写错误意外把后台锁死或静默放开；
 * 显式开启但白名单为空时由 adminGateBlocks 统一按 fail-closed 处理。
 */
export function parseAdminGateSwitch(raw?: string | null): boolean | null {
  const value = (raw ?? "").trim().toLowerCase();
  if (!value) return null;
  if (GATE_ON_VALUES.has(value)) return true;
  if (GATE_OFF_VALUES.has(value)) return false;
  return null;
}

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let out = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    out = ((out << 8) | n) >>> 0;
  }
  return out;
}

function inCidr(ip: number, network: number, bits: number): boolean {
  if (bits === 0) return true;
  const mask = bits === 32 ? 0xffffffff : (0xffffffff << (32 - bits)) >>> 0;
  return (ip & mask) >>> 0 === (network & mask) >>> 0;
}

/**
 * 解析白名单：逗号/分号/空白分隔，支持精确 IP 与 IPv4 CIDR（如 1.2.3.0/24）。
 * 非法条目直接丢弃，不做猜测（写错域名不会悄悄放行全站）。
 */
export function parseAdminAllowList(raw?: string | null): AdminAllowList {
  const value = (raw ?? "").trim();
  if (OFF_VALUES.has(value.toLowerCase())) return { enabled: false, exact: [], cidrs: [] };

  const exact: string[] = [];
  const cidrs: Array<{ network: number; bits: number }> = [];
  for (const item of value.split(/[,;\s]+/)) {
    if (!item) continue;
    const slash = item.indexOf("/");
    if (slash < 0) {
      if (isIpAddress(item)) exact.push(item.toLowerCase());
      continue;
    }
    const network = ipv4ToInt(item.slice(0, slash));
    const bits = Number(item.slice(slash + 1));
    if (network === null || !Number.isInteger(bits) || bits < 0 || bits > 32) continue;
    cidrs.push({ network, bits });
  }
  return { enabled: true, exact, cidrs };
}

/** /admin、/admin/、/admin/xxx 都算后台路径；顺带把大小写与 %61dmin 这类编码归一 */
export function isAdminPath(pathname: string): boolean {
  let p = pathname;
  try {
    p = decodeURIComponent(pathname);
  } catch {
    /* 非法编码保持原值，按原样判断 */
  }
  p = p.toLowerCase().replace(/\/+$/, "");
  return p === "/admin" || p.startsWith("/admin/");
}

export function adminGateBlocks(input: {
  pathname: string;
  ip: string;
  raw?: string | null;
  gate?: string | null;
}): boolean {
  if (!isAdminPath(input.pathname)) return false;

  const gate = parseAdminGateSwitch(input.gate);
  if (gate === false) return false;

  const allow = parseAdminAllowList(input.raw);
  // 开关未设置时沿用旧行为：没有有效白名单就不拦人。
  if (gate === null && !allow.enabled) return false;

  // 无法确定真实来源（未配 TRUST_PROXY / 头被清空）时不阻断，避免把所有人一起锁在门外
  if (input.ip === "local" || !isIpAddress(input.ip)) return false;

  // 显式开启但白名单为空或全是非法条目：fail-closed。
  if (!allow.enabled || (!allow.exact.length && !allow.cidrs.length)) return true;

  const ip = input.ip.toLowerCase();
  if (allow.exact.includes(ip)) return false;

  const ipInt = ipv4ToInt(ip);
  if (ipInt !== null) {
    for (const cidr of allow.cidrs) {
      if (inCidr(ipInt, cidr.network, cidr.bits)) return false;
    }
  }
  return true;
}
