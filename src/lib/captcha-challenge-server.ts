import { cookies } from "next/headers";
import { CAPTCHA_COOKIE, CAPTCHA_KIND_FIELD, parseCaptchaKind } from "./captcha.ts";
import {
  graphicCaptchaRules,
  mathCaptchaRules,
  verifyCaptchaChallenge,
  type CaptchaDecision,
} from "./captcha-challenge.ts";
import { consumeCaptcha } from "./queries.ts";

/** Server Action 版本：从 httpOnly cookie 读票据，校验后删除 cookie */
export async function verifyCaptchaFromFormData(formData: FormData): Promise<CaptchaDecision> {
  const jar = await cookies();
  const ticket = jar.get(CAPTCHA_COOKIE)?.value ?? "";
  const kind = parseCaptchaKind(formData.get(CAPTCHA_KIND_FIELD));
  return verifyCaptchaChallenge({
    ticket,
    input: formData.get("captcha"),
    rules: kind === "math" ? mathCaptchaRules : graphicCaptchaRules,
    consume: (id, code) => consumeCaptcha(id, code),
    onSettled: () => {
      jar.delete(CAPTCHA_COOKIE);
    },
  });
}
