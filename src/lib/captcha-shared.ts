/**
 * 客户端/服务端共用的验证码元数据（禁止引入 node:crypto 等 Node 内建模块）。
 */
export const CAPTCHA_KIND_FIELD = "captcha-kind";
export type CaptchaKind = "graphic" | "math";

/** 挑战类型只是输入归一化提示，不是授权凭据；非法值一律回退图形码 */
export function parseCaptchaKind(raw: unknown): CaptchaKind {
  return String(raw ?? "") === "math" ? "math" : "graphic";
}
