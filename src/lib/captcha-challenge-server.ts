import { cookies } from "next/headers";
import { CAPTCHA_COOKIE, decodeCaptchaTicket } from "./captcha.ts";
import {
  graphicCaptchaRules,
  mathCaptchaRules,
  verifyCaptchaChallenge,
  type CaptchaDecision,
} from "./captcha-challenge.ts";
import { consumeCaptcha } from "./queries.ts";

/**
 * Server Action 版本：从 httpOnly cookie 读票据，校验后删除 cookie。
 *
 * 挑战类型只认服务端票据里的前缀（encodeCaptchaTicket 写入），绝不读取表单
 * 里的类型字段：该字段客户端可篡改，按它选规则会把图形票据切到算术规则。
 * 无前缀旧票据由 decodeCaptchaTicket 按 graphic 兼容处理。
 */
export async function verifyCaptchaFromFormData(formData: FormData): Promise<CaptchaDecision> {
  const jar = await cookies();
  const decoded = decodeCaptchaTicket(jar.get(CAPTCHA_COOKIE)?.value ?? "");
  const kind = decoded?.kind ?? "graphic";
  return verifyCaptchaChallenge({
    ticket: decoded?.id ?? "",
    input: formData.get("captcha"),
    rules: kind === "math" ? mathCaptchaRules : graphicCaptchaRules,
    consume: (id, code) => consumeCaptcha(id, code),
    onSettled: () => {
      jar.delete(CAPTCHA_COOKIE);
    },
  });
}
