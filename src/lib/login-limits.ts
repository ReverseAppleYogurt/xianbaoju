import { peekRateLimit, rateLimit } from "./ratelimit.ts";

type Bucket = readonly [key: string, limit: number, windowMs: number];

/**
 * 先预检全部桶、全部通过才统一消耗配额。
 * 逐层「检查即扣」会让最后一层的 60 秒冷却拒绝，把前面单邮箱 1 小时配额也扣掉，
 * 攻击者只需 4 次请求就能耗尽受害者邮箱配额；预检可以从根上避免这种借刀杀人。
 */
function consumeAll(buckets: Bucket[]): boolean {
  if (!buckets.every(([key, limit, windowMs]) => peekRateLimit(key, limit, windowMs))) {
    return false;
  }
  for (const [key, limit, windowMs] of buckets) rateLimit(key, limit, windowMs);
  return true;
}

/**
 * 发验证码的四层限流，抽成纯函数便于单测（server action 里只需 clientIp + email）。
 *
 * 为什么必须加 email 维度：只有 IP / 全站桶时，换 IP 就能对同一邮箱持续发码，
 * 既轰炸受害者邮箱、拖垮 SMTP 域名信誉，又（在「发新码作废旧码」的旧实现下）
 * 让受害者刚收到的码不断失效，等于永久锁死登录。
 */
export function checkSendCodeLimit(ip: string, email: string): boolean {
  // 未配 TRUST_PROXY 时 ip 恒为 "local"，per-IP 桶会退化成「全站 6 次/10 分钟」，
  // 一个人就能锁死全站登录，这种部署只保留全站桶。
  const buckets: Bucket[] = [];
  if (ip !== "local") buckets.push([`login-send:${ip}`, 6, 10 * 60_000]);
  buckets.push(["login-send:__global", 90, 10 * 60_000]);
  buckets.push([`login-send:email:${email}`, 3, 60 * 60_000]);
  buckets.push([`login-send:cool:${email}`, 1, 60_000]);
  return consumeAll(buckets);
}

/**
 * 后台登录限流。全站桶无条件生效：默认部署（compose 未注入 TRUST_PROXY）里
 * clientIp() 恒为 "local"，旧代码在 ip === "local" 时整段跳过限流，单口令可无限爆破。
 */
export function checkAdminLoginLimit(ip: string): boolean {
  const buckets: Bucket[] = [["admin-login:__global", 20, 10 * 60_000]];
  if (ip !== "local") buckets.push([`admin-login:${ip}`, 8, 10 * 60_000]);
  return consumeAll(buckets);
}
