import { randomInt } from "node:crypto";

/**
 * 图形验证码：服务端自绘 SVG（零新增依赖，不需要 sharp/canvas）。
 *
 * 设计取舍：
 * - 只出图 + 把「一次性票据 id」放进 httpOnly cookie，答案不落 cookie；
 *   旧式「把答案签名后放 cookie」的问题是可离线穷举（4 位字符仅 100 万种，
 *   拿到 cookie 就能本地爆破），所以答案必须留在服务端（captchas 表）。
 * - 校验是**一次性**的：无论对错都在校验时把票据置 used，杜绝同一张图重复提交。
 * - 4 位 × 32 字符 = 1,048,576 种，配合 per-IP 10 次/10 分钟的失败限流，爆破不可行。
 * - 字符集去掉 0/O/1/I，避免用户明明看对却永远输不对。
 */
export const CAPTCHA_COOKIE = "zh_cap";
export const CAPTCHA_TTL_MS = 3 * 60 * 1000;
export const CAPTCHA_TTL_MINUTES = 3;
export const CAPTCHA_LENGTH = 4;
export const CAPTCHA_CHARSET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export function randomCaptchaCode(): string {
  let out = "";
  for (let i = 0; i < CAPTCHA_LENGTH; i++)
    out += CAPTCHA_CHARSET[randomInt(CAPTCHA_CHARSET.length)];
  return out;
}

/** 用户输入归一化：去空白、统一大写（字符集全大写，不区分大小写更宽容） */
export function normalizeCaptchaInput(raw: unknown): string {
  return String(raw ?? "")
    .replace(/\s+/g, "")
    .toUpperCase()
    .slice(0, CAPTCHA_LENGTH);
}

const INK = ["#2b2b2b", "#31465f", "#7a3b2e", "#3f5b3a", "#5a3f6b", "#20303f"];

function jitter(base: number, range: number): number {
  return base + randomInt(-range, range + 1);
}

/**
 * 生成 SVG。
 * 安全：所有嵌入内容都来自本模块生成的字符白名单与数字，无任何用户输入，
 * 不存在注入面；作为 <img src> 加载时 SVG 内的脚本也不会执行（且本来就没有脚本）。
 */
export function buildCaptchaSvg(code: string): string {
  const width = 116;
  const height = 38;
  const lines: string[] = [];

  // 干扰线：曲线而不是直线，直线很容易被当成字符的一笔
  for (let i = 0; i < 3; i++) {
    const y1 = randomInt(4, height - 4);
    const y2 = randomInt(4, height - 4);
    const c1 = randomInt(10, width - 10);
    const c2 = randomInt(10, width - 10);
    lines.push(
      `<path d="M2 ${y1} Q${c1} ${randomInt(0, height)} ${c2} ${randomInt(0, height)} T${width - 2} ${y2}" fill="none" stroke="${INK[randomInt(INK.length)]}" stroke-width="1.1" opacity="0.5"/>`
    );
  }

  // 噪点
  for (let i = 0; i < 26; i++) {
    lines.push(
      `<circle cx="${randomInt(2, width - 2)}" cy="${randomInt(2, height - 2)}" r="${randomInt(1, 2)}" fill="${INK[randomInt(INK.length)]}" opacity="0.35"/>`
    );
  }

  // 字符：等分槽位 + 位置/角度抖动，避免等距排列被按位置切割
  const slot = (width - 16) / CAPTCHA_LENGTH;
  for (let i = 0; i < CAPTCHA_LENGTH; i++) {
    const x = Math.round(12 + i * slot + jitter(0, 2));
    const y = Math.round(26 + jitter(0, 3));
    const rotate = randomInt(-18, 19);
    const size = randomInt(19, 24);
    lines.push(
      `<text x="${x}" y="${y}" font-family="ui-monospace, Consolas, 'Courier New', monospace" font-size="${size}" font-weight="700" fill="${INK[randomInt(INK.length)]}" transform="rotate(${rotate} ${x} ${y})">${code[i]}</text>`
    );
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="图形验证码"><rect width="${width}" height="${height}" fill="#f4f1ea"/>${lines.join("")}</svg>`;
}
