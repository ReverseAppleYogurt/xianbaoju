/**
 * 算术题验证码（U2 C4）回归：生成边界、答案不泄露、一次性票据、两种模式共用校验。
 */
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { register } from "node:module";

import { parseCaptchaKind } from "../src/lib/captcha.ts";
import { resolveCaptchaCookieSecure } from "../src/lib/captcha-http.ts";
import { mathCaptchaRules, verifyCaptchaChallenge } from "../src/lib/captcha-challenge.ts";
import {
  buildMathCaptchaSvg,
  generateMathCaptcha,
  isMathCaptchaAnswer,
  normalizeMathCaptchaInput,
  type MathRandomInt,
} from "../src/lib/math-captcha.ts";

type DbModule = typeof import("../src/lib/db.ts");
type QueriesModule = typeof import("../src/lib/queries.ts");

register("./support/loader.mjs", import.meta.url);

const TMP_DIR = path.join(os.tmpdir(), `zhxb-math-captcha-${process.pid}-${Date.now()}`);
const DB_FILE = path.join(TMP_DIR, "test.db");
let db: DbModule;
let queries: QueriesModule;

before(async () => {
  process.env.DB_PATH = DB_FILE;
  delete process.env.SEED_DEMO;
  fs.mkdirSync(TMP_DIR, { recursive: true });
  db = await import("../src/lib/db.ts");
  queries = await import("../src/lib/queries.ts");
});

after(async () => {
  if (db) await db.closeStore();
  fs.rmSync(TMP_DIR, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

test("算术题：两位数加/减，答案不与操作数重合，答案不在题面里", () => {
  for (let i = 0; i < 500; i++) {
    const { prompt, answer } = generateMathCaptcha();
    assert.match(prompt, /^\d{2} [+-] \d{2} = \?$/);
    assert.match(answer, /^[1-9]\d$/);
    const [left, op, right] = prompt.split(" ");
    const expected = op === "+" ? Number(left) + Number(right) : Number(left) - Number(right);
    assert.equal(Number(answer), expected);
    assert.notEqual(answer, left);
    assert.notEqual(answer, right);
  }
});

test("算术题：注入随机源可复现（加法与减法避让分支）", () => {
  const seq =
    (values: number[]): MathRandomInt =>
    () =>
      values.shift() ?? 0;
  assert.deepEqual(generateMathCaptcha(seq([0, 10, 10])), {
    prompt: "10 + 10 = ?",
    answer: "20",
  });
  assert.deepEqual(generateMathCaptcha(seq([1, 10, 20])), {
    prompt: "21 - 11 = ?",
    answer: "10",
  });
});

test("算术答案归一化允许空格但不接受前导零/越界长度", () => {
  assert.equal(normalizeMathCaptchaInput(" 4 2 "), "42");
  assert.equal(normalizeMathCaptchaInput("1 2 3"), "12");
  assert.equal(normalizeMathCaptchaInput(null), "");
  assert.equal(isMathCaptchaAnswer("42"), true);
  assert.equal(isMathCaptchaAnswer("4"), false);
  assert.equal(isMathCaptchaAnswer("042"), false);
  assert.equal(isMathCaptchaAnswer("abc"), false);
  assert.equal(parseCaptchaKind("math"), "math");
  assert.equal(parseCaptchaKind("MATH"), "graphic");
  assert.equal(parseCaptchaKind(null), "graphic");
});

test("算术题 SVG 只含题面，不含答案/脚本/属性注入", () => {
  const svg = buildMathCaptchaSvg("21 - 11 = ?");
  assert.match(svg, /aria-label="算术验证码"/);
  assert.match(svg, /21 - 11 = \?/);
  assert.doesNotMatch(svg, /answer|data-answer|<script|onload=|javascript:/i);
  assert.ok(!svg.includes(">10<"), "答案 10 不能出现在可见文本里");
});

test("算术票据一次性：答错后同一票据不可再用", async () => {
  const id = "math-ticket";
  await queries.insertCaptcha(id, "42");
  assert.equal(await queries.consumeCaptcha(id, "41"), false);
  assert.equal(await queries.consumeCaptcha(id, "42"), false);
});

test("统一校验：math 规则接受两位数、拒绝单字符；无票据不消费", async () => {
  let consumed = 0;
  let settled = 0;
  const consume = async (_id: string, code: string) => {
    consumed++;
    return code === "42";
  };
  const onSettled = () => {
    settled++;
  };

  assert.deepEqual(
    await verifyCaptchaChallenge({
      ticket: "",
      input: "42",
      consume,
      onSettled,
      rules: mathCaptchaRules,
    }),
    { ok: false, reason: "missing" }
  );
  assert.equal(consumed, 0);

  assert.deepEqual(
    await verifyCaptchaChallenge({
      ticket: "t",
      input: "4",
      consume,
      onSettled,
      rules: mathCaptchaRules,
    }),
    { ok: false, reason: "wrong" }
  );
  assert.deepEqual(
    await verifyCaptchaChallenge({
      ticket: "t",
      input: " 4 2 ",
      consume,
      onSettled,
      rules: mathCaptchaRules,
    }),
    { ok: true, reason: "ok" }
  );
  assert.equal(consumed, 2);
  assert.equal(settled, 2);
});

test("票据 Secure：XFP 首段优先，缺失时回退 NODE_ENV", () => {
  const req = (headers: Record<string, string>, protocol = "http:") =>
    ({
      headers: { get: (k: string) => headers[k.toLowerCase()] ?? null },
      nextUrl: { protocol },
    }) as unknown as Parameters<typeof resolveCaptchaCookieSecure>[0];

  assert.equal(resolveCaptchaCookieSecure(req({ "x-forwarded-proto": "https, http" })), true);
  assert.equal(resolveCaptchaCookieSecure(req({ "x-forwarded-proto": "http, https" })), false);
  assert.equal(resolveCaptchaCookieSecure(req({}, "https:")), false);
  assert.equal(resolveCaptchaCookieSecure(req({}, "http:")), false);

  const previous = process.env.NODE_ENV;
  try {
    Object.assign(process.env, { NODE_ENV: "production" });
    assert.equal(resolveCaptchaCookieSecure(req({}, "http:")), true);
    Object.assign(process.env, { NODE_ENV: "development" });
    assert.equal(resolveCaptchaCookieSecure(req({}, "http:")), false);
  } finally {
    if (previous === undefined) Reflect.deleteProperty(process.env, "NODE_ENV");
    else Object.assign(process.env, { NODE_ENV: previous });
  }
});
