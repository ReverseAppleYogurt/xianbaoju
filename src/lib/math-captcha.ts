import { randomInt } from "node:crypto";

/**
 * 算术题验证码：图形验证码的无障碍替代（U2 C4）。
 *
 * 答案只写进 captchas.code，SVG 只画题目；与图形码共用 zh_cap 一次性票据，
 * 因此「答案空间只有两位」不构成爆破面：一张票答错也立即置 used。
 */
export type MathCaptcha = { prompt: string; answer: string };
export type MathRandomInt = (minInclusive: number, maxExclusive: number) => number;

const defaultRandom: MathRandomInt = (min, max) => randomInt(min, max);

export function generateMathCaptcha(rand: MathRandomInt = defaultRandom): MathCaptcha {
  if (rand(0, 2) === 0) {
    const a = rand(10, 90);
    const b = rand(10, 100 - a);
    return { prompt: `${a} + ${b} = ?`, answer: String(a + b) };
  }

  const answer = rand(10, 90);
  let a = rand(answer + 10, 100);
  if (a === answer * 2) a += 1;
  const b = a - answer;
  return { prompt: `${a} - ${b} = ?`, answer: String(answer) };
}

/** 允许用户在数字之间留空格（例如手写输入 "4 2"），只保留前两位数字 */
export function normalizeMathCaptchaInput(raw: unknown): string {
  return String(raw ?? "")
    .replace(/\D/g, "")
    .slice(0, 2);
}

/** 答案固定两位且首位非零：禁止 "04" 这种等价写法污染一次性比对 */
export function isMathCaptchaAnswer(code: string): boolean {
  return /^[1-9]\d$/.test(code);
}

/** prompt 由生成器产生，只含数字与运算符；这里仍做白名单兜底，避免任何注入面 */
export function buildMathCaptchaSvg(prompt: string): string {
  const safe = /^\d{2} [+-] \d{2} = \?$/.test(prompt) ? prompt : "?? + ?? = ?";
  return (
    '<svg xmlns="http://www.w3.org/2000/svg" width="116" height="38" viewBox="0 0 116 38" ' +
    'role="img" aria-label="算术验证码">' +
    '<rect width="116" height="38" fill="#f4f1ea"/>' +
    '<text x="58" y="25" text-anchor="middle" font-family="monospace" font-size="17" ' +
    `font-weight="600" fill="#2b2b2b">${safe}</text></svg>`
  );
}
