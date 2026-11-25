import { CAPTCHA_LENGTH, normalizeCaptchaInput } from "./captcha.ts";

/**
 * 评论/反馈共用的图形验证码校验（U2 C1）。
 *
 * 与登录链路保持同一口径：cookie 只放一次性票据 id，答案留服务端；
 * 无论对错都消费票据，失败后页面用 refreshKey 强制换图。
 * 本文件只放纯逻辑，Server Action 包装在 captcha-challenge-server.ts，便于单测。
 */
export type CaptchaReason = "ok" | "missing" | "wrong";
export type CaptchaDecision = { ok: boolean; reason: CaptchaReason };

export type CaptchaDeps = {
  ticket: string;
  input: unknown;
  consume: (ticket: string, code: string) => Promise<boolean>;
  onSettled?: () => void | Promise<void>;
};

/** 纯逻辑版本，便于单测注入票据/答案/消费函数 */
export async function verifyCaptchaChallenge({
  ticket,
  input,
  consume,
  onSettled,
}: CaptchaDeps): Promise<CaptchaDecision> {
  const code = normalizeCaptchaInput(input);
  // 没有票据时没有可消费的行：早退，避免两次 0 行 UPDATE 触发无谓的缓存失效
  if (!ticket) return { ok: false, reason: "missing" };
  const consumed = await consume(ticket, code);
  if (onSettled) await onSettled();
  const ok = code.length === CAPTCHA_LENGTH && consumed;
  return { ok, reason: ok ? "ok" : "wrong" };
}
