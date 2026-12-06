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

/**
 * 图形验证码出图限流。出图会写一行 captchas，必须有上限，否则就是磁盘/CPU 放大器的入口。
 * per-IP 桶在 ip === "local" 时退化为全站桶会锁死所有人，故只在拿到真实 IP 时启用。
 */
export function checkCaptchaLimit(ip: string): boolean {
  const buckets: Bucket[] = [["captcha:__global", 600, 10 * 60_000]];
  if (ip !== "local") buckets.push([`captcha:${ip}`, 30, 10 * 60_000]);
  return consumeAll(buckets);
}

/** 账号数据导出/删除限流（U3）：删除更严格，且 local 部署不加 per-IP 桶 */
export function checkUserAccountOpLimit(
  op: "export" | "delete",
  userId: number,
  ip: string
): boolean {
  const deleting = op === "delete";
  const buckets: Bucket[] = [
    [`user-op:${op}:user:${userId}`, deleting ? 1 : 3, 60 * 60_000],
    [`user-op:${op}:__global`, deleting ? 30 : 120, 60 * 60_000],
  ];
  if (ip !== "local") {
    buckets.push([`user-op:${op}:ip:${ip}`, deleting ? 5 : 15, 60 * 60_000]);
  }
  return consumeAll(buckets);
}

/**
 * 密码登录的「每次尝试」限流（IP + 全站）。
 *
 * 单邮箱维度不能放在这里同步扣：密码错误才该计入，否则攻击者随便试 10 次
 * 就能把受害者邮箱的桶打满、让其无法登录（与验证码链路同一条教训，见 checkSendCodeLimit 注释）。
 * 失败计数由 action 在 verifyPassword 返回 false 后调用 penalizePasswordFail。
 */
export function checkPasswordLoginLimit(ip: string): boolean {
  const buckets: Bucket[] = [["login-pwd:__global", 200, 10 * 60_000]];
  if (ip !== "local") buckets.push([`login-pwd:${ip}`, 10, 10 * 60_000]);
  return consumeAll(buckets);
}

/** 记录一次密码登录失败；返回 false 表示该邮箱失败次数已超限，应直接拒绝继续尝试 */
export function penalizePasswordFail(email: string): boolean {
  return rateLimit(`login-pwd:email:${email}`, 10, 10 * 60_000).ok;
}

/**
 * 注册限流。注册是「写库 + 发信」的组合动作，比登录更贵：
 * per-IP 5 次/小时足够真人用，全站 30 次/小时防止被当成批量养号入口。
 */
export function checkRegisterLimit(ip: string): boolean {
  const buckets: Bucket[] = [["register:__global", 30, 60 * 60_000]];
  if (ip !== "local") buckets.push([`register:${ip}`, 5, 60 * 60_000]);
  return consumeAll(buckets);
}

/**
 * 邮件订阅限流（2026-11-24）：订阅是「写库 + 发确认信」，攻击面是换 IP 对同一邮箱
 * 反复发确认信（骚扰 + 拖垮发信域信誉）。双 opt-in 让后果限于一封确认信，但仍需
 * 单邮箱维度。复用 login-limits 的多层预检，避免全站桶冷却拒绝时误扣邮箱配额。
 * per-IP 桶在 ip === "local"（未配 TRUST_PROXY）时退化成全站桶会锁死所有人，故跳过。
 */
export function checkSubscribeLimit(ip: string, email: string): boolean {
  const buckets: Bucket[] = [["sub:global", 200, 60 * 60_000]];
  if (ip !== "local") buckets.push([`sub:${ip}`, 5, 10 * 60_000]);
  buckets.push([`sub:email:${email}`, 3, 60 * 60_000]);
  return consumeAll(buckets);
}

/**
 * 找回密码发码限流：与登录码分桶，避免重置请求消耗登录配额（或反过来被借刀杀人）。
 * 仍然使用 consumeAll 预检，冷却拒绝不误扣邮箱的每小时配额。
 */
export function checkResetSendLimit(ip: string, email: string): boolean {
  const buckets: Bucket[] = [["reset-send:__global", 40, 60 * 60_000]];
  if (ip !== "local") buckets.push([`reset-send:${ip}`, 5, 10 * 60_000]);
  buckets.push([`reset-send:email:${email}`, 3, 60 * 60_000]);
  buckets.push([`reset-send:cool:${email}`, 1, 60_000]);
  return consumeAll(buckets);
}

/** 重置提交限流：预检按 IP/全站，失败计数只在验证码错误后由调用方扣。 */
export function checkResetVerifyLimit(ip: string): boolean {
  const buckets: Bucket[] = [["reset-verify:__global", 60, 10 * 60_000]];
  if (ip !== "local") buckets.push([`reset-verify:${ip}`, 10, 10 * 60_000]);
  return consumeAll(buckets);
}

/** 记录一次重置码错误；返回 false 表示该邮箱失败次数已超限 */
export function penalizeResetVerifyFail(email: string): boolean {
  return rateLimit(`reset-verify:email:${email}`, 10, 10 * 60_000).ok;
}
