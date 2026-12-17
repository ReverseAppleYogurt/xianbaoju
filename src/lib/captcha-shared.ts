/**
 * 客户端/服务端共用的验证码元数据（禁止引入 node:crypto 等 Node 内建模块）。
 */
export const CAPTCHA_KIND_FIELD = "captcha-kind";
export type CaptchaKind = "graphic" | "math";
export type CaptchaTicket = { id: string; kind: CaptchaKind };

/**
 * 挑战类型只是输入归一化提示，不是授权凭据；非法值一律回退图形码。
 * 仅供客户端 UI 与表单回显使用，服务端校验一律以 cookie 票据里的类型前缀为准。
 */
export function parseCaptchaKind(raw: unknown): CaptchaKind {
  return String(raw ?? "") === "math" ? "math" : "graphic";
}

/**
 * 验证码 cookie 票据编解码：把挑战类型绑进票据（"g.<id>" / "m.<id>"）。
 *
 * 为什么类型必须进服务端票据：表单里的 captcha-kind 可被客户端篡改，
 * 若按表单字段选规则，攻击者能把图形码票据切到算术规则（两位数仅约 1/81 盲猜）。
 *
 * 为什么用 "." 而不是 ":" 作分隔符：Next 的 ResponseCookies 序列化会对 cookie 值做
 * encodeURIComponent，"g:<id>" 实际下发成 "g%3A<id>"，浏览器/E2E 读到的不是原始冒号；
 * "." 属于 encodeURIComponent 不转义的非保留字符，且不是 base64url 字符，
 * 不会与随机票据 id 冲突。
 *
 * 解码同时兼容新写法（g./m.）、曾短暂使用过的冒号写法（g:/m:）与无前缀旧票据
 * （一律按 graphic 处理，旧版本只发过图形码票据）。
 */
export function encodeCaptchaTicket(id: string, kind: CaptchaKind): string {
  return `${kind === "math" ? "m" : "g"}.${id}`;
}

export function decodeCaptchaTicket(raw: unknown): CaptchaTicket | null {
  const value = String(raw ?? "");
  if (!value) return null;
  if (value.startsWith("g.") || value.startsWith("g:"))
    return { id: value.slice(2), kind: "graphic" };
  if (value.startsWith("m.") || value.startsWith("m:")) return { id: value.slice(2), kind: "math" };
  return { id: value, kind: "graphic" };
}
