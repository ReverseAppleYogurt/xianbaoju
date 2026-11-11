import crypto from "node:crypto";

/**
 * 用户密码哈希：Node 内置 scrypt，零新增依赖（不引入 bcrypt/argon2 原生模块，
 * 避免 Dockerfile 里再装一套编译工具链）。
 *
 * 存储格式：`scrypt$N$r$p$<saltBase64>$<hashBase64>`
 * - 参数写进字符串，将来调强度不会让老密码全部失效；
 * - 每个密码独立 16 字节随机盐，抵抗彩虹表与相同密码同哈希；
 * - 比较用 timingSafeEqual，不允许上层用 `===` 比哈希。
 *
 * 与后台口令（src/lib/auth.ts 的 sha256 + 环境变量）刻意分开：
 * 后台口令是运维单口令、来源是 env；用户密码是持久化数据，必须加盐慢哈希。
 */
const N = 16384;
const R = 8;
const P = 1;
const KEY_LEN = 64;
const SALT_BYTES = 16;
/** 128 * N * r = 16MiB，留一倍余量给 Node 内部开销 */
const MAX_MEM = 64 * 1024 * 1024;

export const PASSWORD_MIN = 8;
/** scrypt 没有 bcrypt 的 72 字节截断问题，但仍设上限：密码是攻击者可控输入，长度直接影响 CPU 成本 */
export const PASSWORD_MAX = 128;

/**
 * 常见弱口令（小写比对）。不做复杂度强制（大小写+符号），因为那只会把用户推向
 * `Password1!` 这类更可预测的串；长度 + 黑名单更有效，也不与「好密码」打架。
 */
const WEAK = new Set([
  "12345678",
  "123456789",
  "1234567890",
  "password",
  "password1",
  "password123",
  "passw0rd",
  "qwertyui",
  "qwerty123",
  "abc12345",
  "abcd1234",
  "admin123",
  "administrator",
  "iloveyou",
  "welcome1",
  "letmein1",
  "1qaz2wsx",
  "1q2w3e4r",
  "a1234567",
  "aaaaaa11",
  "zhxb1234",
  "xianbaoju",
]);

export type PasswordProblem = "blank" | "short" | "long" | "weak";

/**
 * 校验密码策略，返回错误码（页面侧映射文案）；null 表示可用。
 * 纯函数，不依赖请求上下文，便于单测直接断言。
 */
export function passwordProblem(password: string): PasswordProblem | null {
  if (!password || !password.trim()) return "blank";
  if (password.length < PASSWORD_MIN) return "short";
  if (password.length > PASSWORD_MAX) return "long";
  if (WEAK.has(password.toLowerCase())) return "weak";
  return null;
}

function scryptAsync(password: string, salt: Buffer, keylen: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, keylen, { N, r: R, p: P, maxmem: MAX_MEM }, (err, key) => {
      if (err) reject(err);
      else resolve(key as Buffer);
    });
  });
}

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(SALT_BYTES);
  const key = await scryptAsync(password, salt, KEY_LEN);
  return `scrypt$${N}$${R}$${P}$${salt.toString("base64")}$${key.toString("base64")}`;
}

type Parsed = { n: number; r: number; p: number; salt: Buffer; hash: Buffer };

function parse(stored: string): Parsed | null {
  const parts = stored.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return null;
  const n = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  // 参数来自数据库（自产），但仍做范围校验：一行被篡改的记录不该把进程拖到下不来
  if (!Number.isInteger(n) || !Number.isInteger(r) || !Number.isInteger(p)) return null;
  if (n < 1024 || n > 1 << 20 || r < 1 || r > 32 || p < 1 || p > 16) return null;
  let salt: Buffer;
  let hash: Buffer;
  try {
    salt = Buffer.from(parts[4], "base64");
    hash = Buffer.from(parts[5], "base64");
  } catch {
    return null;
  }
  if (salt.length < 8 || hash.length < 16) return null;
  return { n, r, p, salt, hash };
}

/** 是否是本模块产出的哈希（用于区分「老账号没设密码」与「密码是别的算法」） */
export function isPasswordHash(value: string | null | undefined): boolean {
  return Boolean(value) && parse(String(value)) !== null;
}

/**
 * 校验密码。
 * 注意：调用方在「用户不存在」时也必须调用一次本函数（传 DUMMY_HASH），
 * 否则「查无此人立刻返回」的响应时间明显短于「密码错」，可被用来枚举已注册邮箱。
 */
export async function verifyPassword(
  password: string,
  stored: string | null | undefined
): Promise<boolean> {
  const parsed = stored ? parse(stored) : null;
  if (!parsed) return false;
  // 密码上限与登录入口一致；超长输入不进入 KDF，避免被当成放大器
  if (password.length > PASSWORD_MAX) return false;

  const actual = await new Promise<Buffer>((resolve, reject) => {
    crypto.scrypt(
      password,
      parsed.salt,
      parsed.hash.length,
      { N: parsed.n, r: parsed.r, p: parsed.p, maxmem: MAX_MEM },
      (err, key) => {
        if (err) reject(err);
        else resolve(key as Buffer);
      }
    );
  }).catch(() => null);
  if (!actual || actual.length !== parsed.hash.length) return false;

  try {
    return crypto.timingSafeEqual(actual, parsed.hash);
  } catch {
    return false;
  }
}

/**
 * 固定格式的「空哈希」：用户不存在时拿它跑一次同成本的 scrypt。
 * 用运行时构造而不是硬编码字符串，避免手抄 base64 出错。
 */
export const DUMMY_HASH = `scrypt$${N}$${R}$${P}$${Buffer.alloc(SALT_BYTES).toString("base64")}$${Buffer.alloc(KEY_LEN).toString("base64")}`;
