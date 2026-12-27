"use server";

import { headers } from "next/headers";

import { normalizeEmail, subscribeEmail } from "@/lib/email-subscribers";
import { checkSubscribeLimit } from "@/lib/login-limits";
import { mailConfigured, sendSubscribeConfirm } from "@/lib/mail";
import { clientIp } from "@/lib/req";
import { normalizeSubscribeChannel } from "@/lib/stat-collect";
import { resolveSiteOrigin } from "@/lib/site-origin";

export type SubscribeState = { ok: boolean; message: string };

/**
 * 订阅每日精选（双 opt-in）：
 * 写库后发确认信，用户点确认链接才进发送列表。
 *
 * - 统一文案：不区分「新订阅 / 已订阅 / 已退订」，避免被用来枚举某邮箱是否订阅过本站；
 * - 确认信 fire-and-forget：SMTP 慢不能卡住表单，且失败不影响用户重试；
 * - 限流三层（可识别真实 IP 时每 IP 5 次/10 分钟 + 全站 200 次/小时 + 单邮箱 3 次/小时，
 *   多层预检后统一扣；ip=local 时跳过 per-IP 桶只留全站 + 单邮箱），只挡明显滥用，
 *   真正的防滥用靠双 opt-in——没有确认点击就不会有任何群发邮件发出。
 */
export async function subscribeAction(
  _prev: SubscribeState,
  formData: FormData
): Promise<SubscribeState> {
  const email = normalizeEmail(formData.get("email"));
  if (!email) return { ok: false, message: "邮箱格式不正确，请检查后重试。" };

  const ip = await clientIp().catch(() => "local");
  // 多层预检后统一扣：单邮箱 3 次/小时，防止换 IP 反复给同一邮箱发确认信。
  // 统一文案不区分是哪一层拒绝，避免被用来探测限流状态。
  if (!checkSubscribeLimit(ip, email)) {
    return { ok: false, message: "提交太频繁，请稍后再试。" };
  }

  // 白名单归一复用 stat-collect 的 CHANNEL_SLUG_RE（与原内联正则完全一致），
  // 不记录邮箱 / 渠道原文到日志，SMTP 未配置时依旧提前降级返回
  const channel = normalizeSubscribeChannel(formData.get("channel"));

  // 先判 SMTP：未配置就别写库，避免留下一堆永远收不到确认信的待确认记录
  if (!mailConfigured()) {
    return { ok: false, message: "邮件服务暂未就绪，请稍后再试或改用 RSS。" };
  }

  // 统一文案：不区分「新订阅 / 已订阅 / 已退订」，防止被用来枚举某邮箱是否订阅过本站
  const okMessage =
    "如果该邮箱可用，你会收到一封确认邮件；点邮件里的「确认订阅」即完成（30 天内有效）。";

  let outcome: Awaited<ReturnType<typeof subscribeEmail>>;
  try {
    outcome = await subscribeEmail(email, channel);
  } catch (err) {
    const code = (err as { code?: unknown })?.code;
    const reason = err instanceof Error ? err.message : String(err);
    if (code === "SQLITE_CONSTRAINT_UNIQUE" || /UNIQUE constraint failed/i.test(reason)) {
      // 唯一约束冲突说明另一路已成功写入并会发确认信；按统一成功口径返回，
      // 不能吞成 status:"invalid" 的「订阅失败」假失败，也不重复发信。
      return { ok: true, message: okMessage };
    }
    // 其他 DB 故障保留通用提示，与入口的「邮箱格式不正确」分开；日志不记 PII/token
    console.warn(
      JSON.stringify({
        event: "subscribe_write_failed",
        errorType: err instanceof Error ? err.name : "unknown",
      })
    );
    return { ok: false, message: "订阅失败，请稍后再试。" };
  }
  if (outcome.status === "invalid") {
    // 格式错误已在入口拦截；此处仅作类型收窄兜底，不复用 DB 故障文案
    return { ok: false, message: "邮箱格式不正确，请检查后重试。" };
  }

  // 已确认用户不重复发确认信（否则邮箱里会堆同样的邮件）
  if (outcome.status !== "already") {
    void sendConfirmMail(email, outcome.token);
  }

  return { ok: true, message: okMessage };
}

async function sendConfirmMail(email: string, token: string): Promise<void> {
  try {
    const origin = await siteOrigin();
    await sendSubscribeConfirm(
      email,
      `${origin}/api/subscribe/confirm?t=${encodeURIComponent(token)}`,
      `${origin}/api/unsubscribe?t=${encodeURIComponent(token)}`
    );
  } catch (err) {
    // 2026-11-24：只记错误分类，不记邮箱/token/确认链接（防 PII 与 token 进日志）。
    // 发信失败仍对用户显示统一成功文案（防邮箱枚举），但运维可据此发现 SMTP 故障。
    console.warn(
      JSON.stringify({
        event: "subscribe_confirm_mail_failed",
        errorType: err instanceof Error ? err.name : "unknown",
        configured: mailConfigured(),
      })
    );
  }
}

/**
 * 站点根地址：**优先用当前请求的真实协议与 host**，而不是配置里的 NEXT_PUBLIC_SITE_URL。
 *
 * 原因（线上实测）：NEXT_PUBLIC_SITE_URL 配的是 https://xianbaoju.com（为备案后准备），
 * 但当前 443 未开、只有 80 可用；若确认信里拼 https 链接，用户点开必然失败。
 * 用户此刻是通过哪个地址访问的，就用哪个地址回信，等价于「一定可达」。
 * 只在 nginx 明确覆盖过的 Host 头上取值；X-Forwarded-Host 客户端可任意携带，
 * 用它拼邮件链接等于把确认/退订地址交给攻击者控制。
 * Host 还必须命中可信主机白名单（见 lib/site-origin.ts），伪造 Host 直接回退配置地址。
 */
export async function siteOrigin(): Promise<string> {
  let host = "";
  let forwardedProto = "";
  try {
    const h = await headers();
    host = h.get("host") ?? "";
    forwardedProto = h.get("x-forwarded-proto") ?? "";
  } catch {
    /* 不在请求上下文（例如别处复用）时走配置回退 */
  }
  return resolveSiteOrigin({
    host,
    forwardedProto,
    siteUrl: process.env.SITE_URL,
    publicSiteUrl: process.env.NEXT_PUBLIC_SITE_URL,
    nodeEnv: process.env.NODE_ENV,
  });
}
