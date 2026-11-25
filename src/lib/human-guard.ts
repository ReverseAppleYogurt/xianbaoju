import { headers } from "next/headers";
import {
  captchaSubjectDigest,
  checkCaptchaBackoff,
  checkCaptchaSubjectBackoff,
  clearCaptchaFailures,
  clearCaptchaSubjectFailures,
  recordCaptchaFailure,
  recordCaptchaSubjectFailure,
} from "./captcha-backoff.ts";
import { verifyCaptchaFromFormData } from "./captcha-challenge-server.ts";
import { recordCaptchaSecEvent } from "./captcha-events.ts";
import { hasValidHumanCookie, issueHumanCookie } from "./human-ticket.ts";
import { ipPrefix } from "./req-fingerprint.ts";

/**
 * 评论/反馈共用的 L2 人机验证门禁。
 *
 * 顺序：失败冷却 → zh_hv 通过票据 → 图形验证码 → 成功后发 10 分钟票据。
 * 只记 /24 前缀与事件信号，不落完整 IP/UA。
 *
 * `ip === "local"`（未配 TRUST_PROXY 的 standalone）不参与票据/退避：
 * 否则全站共用一个免挑战票据，任一用户失败还能把全站拖进冷却。
 */
export type HumanGuardResult =
  { ok: true } | { ok: false; code: "captcha" | "backoff"; error: string };

export async function requireHumanVerification(
  formData: FormData,
  ip: string,
  subject?: string | number | null
): Promise<HumanGuardResult> {
  const local = ip === "local" || ip === "unknown";
  const subjectDigest = captchaSubjectDigest(subject);
  const hdrs = await headers();
  const ua = hdrs.get("user-agent") ?? "";

  // local/unknown 表示没有可信 IP：不启用 IP 桶（否则全站共用一个），但仍按目标维度退避。
  const backoff = local ? checkCaptchaSubjectBackoff(subject) : checkCaptchaBackoff(ip, subject);
  if (backoff.blocked) {
    console.warn(
      JSON.stringify({
        event: "captcha_block",
        ip: local ? "local" : ipPrefix(ip),
        subject: subjectDigest,
        level: backoff.level,
        retryAfterSec: backoff.retryAfterSec,
      })
    );
    recordCaptchaSecEvent({
      ip,
      ua,
      event: "captcha_block",
      level: backoff.level,
      subject: subjectDigest,
      local,
    });
    return {
      ok: false,
      code: "backoff",
      error: `验证码失败次数过多，请 ${Math.max(1, backoff.retryAfterSec)} 秒后再试。`,
    };
  }

  if (!local && (await hasValidHumanCookie(ip, ua))) return { ok: true };

  const decision = await verifyCaptchaFromFormData(formData);
  if (!decision.ok) {
    const next = local ? recordCaptchaSubjectFailure(subject) : recordCaptchaFailure(ip, subject);
    console.warn(
      JSON.stringify({
        event: "captcha_fail",
        ip: local ? "local" : ipPrefix(ip),
        subject: subjectDigest,
        reason: decision.reason,
        level: next.level,
      })
    );
    recordCaptchaSecEvent({
      ip,
      ua,
      event: "captcha_fail",
      level: next.level,
      reason: decision.reason,
      subject: subjectDigest,
      local,
    });
    return {
      ok: false,
      code: "captcha",
      error: decision.reason === "missing" ? "请先完成验证码。" : "验证码不正确，请换一张再试。",
    };
  }

  if (local) clearCaptchaSubjectFailures(subject);
  else {
    clearCaptchaFailures(ip, subject);
    await issueHumanCookie(ip, ua);
  }
  return { ok: true };
}
