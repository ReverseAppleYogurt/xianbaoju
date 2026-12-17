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

export {
  CAPTCHA_KIND_FIELD,
  parseCaptchaKind,
  encodeCaptchaTicket,
  decodeCaptchaTicket,
  type CaptchaKind,
  type CaptchaTicket,
} from "./captcha-shared.ts";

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

/** 点阵像素边长：5 列 × 7 行 × 3px = 15×21，与原 <text> 字号 19~24 的占位接近 */
const GLYPH_CELL = 3;

/**
 * 5×7 点阵字形表，覆盖 CAPTCHA_CHARSET 全部 32 个字符（无 0/O/1/I）。
 * "#" = 实心像素，"." = 空；每行 5 列、共 7 行。刻意拉开 S/5、Z/2、B/8、
 * G/6、C/G、U/V、M/N/W、E/F、P/R、7/T、J/7 等易混对，保证肉眼可辨。
 * 该表只用于查表画图，字符本身绝不写进 SVG，DOM 里不再有可读的明文答案。
 */
const GLYPHS: Record<string, readonly string[]> = {
  A: [".###.", "#...#", "#...#", "#####", "#...#", "#...#", "#...#"],
  B: ["####.", "#...#", "#...#", "####.", "#...#", "#...#", "####."],
  C: [".###.", "#...#", "#....", "#....", "#....", "#...#", ".###."],
  D: ["####.", "#...#", "#...#", "#...#", "#...#", "#...#", "####."],
  E: ["#####", "#....", "#....", "####.", "#....", "#....", "#####"],
  F: ["#####", "#....", "#....", "####.", "#....", "#....", "#...."],
  G: [".###.", "#...#", "#....", "#.###", "#...#", "#...#", ".###."],
  H: ["#...#", "#...#", "#...#", "#####", "#...#", "#...#", "#...#"],
  J: ["..###", "...#.", "...#.", "...#.", "...#.", "#..#.", ".##.."],
  K: ["#...#", "#..#.", "#.#..", "##...", "#.#..", "#..#.", "#...#"],
  L: ["#....", "#....", "#....", "#....", "#....", "#....", "#####"],
  M: ["#...#", "##.##", "#.#.#", "#...#", "#...#", "#...#", "#...#"],
  N: ["#...#", "##..#", "#.#.#", "#..##", "#...#", "#...#", "#...#"],
  P: ["####.", "#...#", "#...#", "####.", "#....", "#....", "#...."],
  Q: [".###.", "#...#", "#...#", "#...#", "#.#.#", "#..#.", ".##.#"],
  R: ["####.", "#...#", "#...#", "####.", "#.#..", "#..#.", "#...#"],
  S: [".####", "#....", "#....", ".###.", "....#", "....#", "####."],
  T: ["#####", "..#..", "..#..", "..#..", "..#..", "..#..", "..#.."],
  U: ["#...#", "#...#", "#...#", "#...#", "#...#", "#...#", ".###."],
  V: ["#...#", "#...#", "#...#", "#...#", "#...#", ".#.#.", "..#.."],
  W: ["#...#", "#...#", "#...#", "#.#.#", "#.#.#", "##.##", "#...#"],
  X: ["#...#", "#...#", ".#.#.", "..#..", ".#.#.", "#...#", "#...#"],
  Y: ["#...#", "#...#", ".#.#.", "..#..", "..#..", "..#..", "..#.."],
  Z: ["#####", "....#", "...#.", "..#..", ".#...", "#....", "#####"],
  2: [".###.", "#...#", "....#", "...#.", "..#..", ".#...", "#####"],
  3: ["#####", "....#", "....#", ".###.", "....#", "....#", "#####"],
  4: ["...#.", "..##.", ".#.#.", "#..#.", "#####", "...#.", "...#."],
  5: ["#####", "#....", "####.", "....#", "....#", "#...#", ".###."],
  6: ["..##.", ".#...", "#....", "####.", "#...#", "#...#", ".###."],
  7: ["#####", "....#", "...#.", "..#..", ".#...", ".#...", ".#..."],
  8: [".###.", "#...#", "#...#", ".###.", "#...#", "#...#", ".###."],
  9: [".###.", "#...#", "#...#", ".####", "....#", "...#.", ".##.."],
};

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

  // 字符：等分槽位 + 位置/角度抖动，避免等距排列被按位置切割。
  // 每个字符画成一组 <rect> 点阵像素：SVG 里只有像素坐标与颜色，没有任何明文字母/数字。
  const slot = (width - 16) / CAPTCHA_LENGTH;
  for (let i = 0; i < CAPTCHA_LENGTH; i++) {
    const x = Math.round(12 + i * slot + jitter(0, 2));
    const y = Math.round(26 + jitter(0, 3));
    const rotate = randomInt(-18, 19);
    const glyph = GLYPHS[code[i]];
    // code 只作查表键：未覆盖的字符宁可不画，也绝不把明文插值进 SVG。
    if (!glyph) continue;
    const originY = y - 7 * GLYPH_CELL;
    const pixels: string[] = [];
    for (const [row, bits] of glyph.entries()) {
      for (let col = 0; col < bits.length; col++) {
        if (bits[col] !== "#") continue;
        pixels.push(
          `<rect x="${x + col * GLYPH_CELL}" y="${originY + row * GLYPH_CELL}" width="${GLYPH_CELL}" height="${GLYPH_CELL}"/>`
        );
      }
    }
    lines.push(
      `<g data-glyph="" fill="${INK[randomInt(INK.length)]}" transform="rotate(${rotate} ${x} ${y})">${pixels.join("")}</g>`
    );
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="图形验证码"><rect width="${width}" height="${height}" fill="#f4f1ea"/>${lines.join("")}</svg>`;
}
