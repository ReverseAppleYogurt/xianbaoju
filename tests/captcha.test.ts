/**
 * 图形验证码（src/lib/captcha.ts + queries 里的 captchas 表）回归测试。
 *
 * 两件事必须被卡住：
 * 1. 生成侧只剩白名单字符（否则 SVG/输入语义会被污染）；
 * 2. 校验侧严格一次性 —— 同一张图被提交两次，第二次必须失败（防同一图反复猜密码）。
 *
 * 与 queries.test.ts 相同的隔离方式：DB_PATH 指向 os.tmpdir() 下的独立库。
 */
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { register } from "node:module";

import {
  CAPTCHA_LENGTH,
  CAPTCHA_CHARSET,
  buildCaptchaSvg,
  normalizeCaptchaInput,
  randomCaptchaCode,
} from "../src/lib/captcha.ts";

type DbModule = typeof import("../src/lib/db.ts");
type QueriesModule = typeof import("../src/lib/queries.ts");

register("./support/loader.mjs", import.meta.url);

const TMP_DIR = path.join(os.tmpdir(), `zhxb-captcha-${process.pid}-${Date.now()}`);
const DB_FILE = path.join(TMP_DIR, "test.db");

let db: DbModule;
let queries: QueriesModule;

before(async () => {
  // DB_PATH 是 db.ts 的模块级常量，必须在 import 之前设置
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

test("图形码：随机码长度固定且只含白名单字符（无 0/O/1/I）", () => {
  for (let i = 0; i < 200; i++) {
    const code = randomCaptchaCode();
    assert.equal(code.length, CAPTCHA_LENGTH);
    for (const ch of code) assert.ok(CAPTCHA_CHARSET.includes(ch), `非法字符 ${ch}`);
    assert.doesNotMatch(code, /[01OI]/, "易混淆字符不应出现");
  }
});

test("图形码：输入归一化（去空白 / 转大写 / 截断）", () => {
  assert.equal(normalizeCaptchaInput(" ab3d "), "AB3D");
  assert.equal(normalizeCaptchaInput("a b\t3d"), "AB3D");
  assert.equal(normalizeCaptchaInput("ABCDEFG"), "ABCD");
  assert.equal(normalizeCaptchaInput(null), "");
  assert.equal(normalizeCaptchaInput(undefined), "");
});

test("图形码：SVG 用点阵画图、绝不泄露明文答案，且含 4 组字符图形", () => {
  const code = "AB3D";
  const svg = buildCaptchaSvg(code);
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  assert.match(svg, /width="116" height="38"/);

  // 明文答案不得出现在 SVG 的任何位置：<text> 元素、单字符文本节点、整体答案串都不行。
  assert.doesNotMatch(svg, /<text/i, "SVG 不应含 <text> 元素");
  assert.doesNotMatch(svg, />\s*[A-Z2-9]\s*<\//, "SVG 不应含单字符明文文本节点");
  for (const ch of code) {
    // 旧断言把「明文泄题」固化成了期望，这里取反加固，不是放宽
    assert.ok(!svg.includes(`>${ch}</text>`), `明文字符 ${ch} 不得出现在 <text> 中`);
    assert.ok(!svg.includes(`>${ch}<`), `明文字符 ${ch} 不得作为元素文本出现`);
  }
  assert.ok(!svg.includes(code), "SVG 不得出现完整答案串（含属性/注释）");

  // 4 个字符各渲染成一组点阵图形，且每组必须真的有 <rect> 像素
  const groups = svg.match(/<g data-glyph=""[\s\S]*?<\/g>/g) ?? [];
  assert.equal(groups.length, CAPTCHA_LENGTH, "应有 4 组字符图形");
  for (const group of groups) assert.match(group, /<rect /, "每组字符图形必须由点阵像素组成");

  assert.doesNotMatch(svg, /<script|onload=|javascript:/i);
});

test("图形码：字符集每个字符都有非空点阵字形，且都不以明文出图", () => {
  for (const ch of CAPTCHA_CHARSET) {
    const svg = buildCaptchaSvg(ch.repeat(CAPTCHA_LENGTH));
    const groups = svg.match(/<g data-glyph=""[\s\S]*?<\/g>/g) ?? [];
    assert.equal(groups.length, CAPTCHA_LENGTH, `字符 ${ch} 缺少点阵字形（会出现空白）`);
    for (const group of groups) assert.match(group, /<rect /, `字符 ${ch} 的点阵为空`);
    assert.doesNotMatch(svg, /<text/i, `字符 ${ch} 不得以 <text> 明文出图`);
    assert.ok(!svg.includes(`>${ch}<`), `字符 ${ch} 不得以单字符明文出现`);
  }
});

test("图形码：票据一次性，正确答案只能用一次", async () => {
  const code = "K7M2";
  const id = "ticket-ok";
  await queries.insertCaptcha(id, code);

  assert.equal(await queries.consumeCaptcha(id, code), true, "首次正确答案应通过");
  assert.equal(await queries.consumeCaptcha(id, code), false, "同一票据不可重复使用");
});

test("图形码：答案错误后票据立即作废（防同一张图反复猜）", async () => {
  const code = "Q4W9";
  const id = "ticket-wrong";
  await queries.insertCaptcha(id, code);

  assert.equal(await queries.consumeCaptcha(id, "XXXX"), false);
  assert.equal(await queries.consumeCaptcha(id, code), false, "答错的票据不得再被使用");
});

test("图形码：过期票据不可用", async () => {
  const code = "Z8N3";
  const id = "ticket-expired";
  // ttl 传负数 => expires_at 早于当前时刻
  await queries.insertCaptcha(id, code, -1);
  assert.equal(await queries.consumeCaptcha(id, code), false);
});

test("图形码：不存在的票据直接失败（不抛错）", async () => {
  assert.equal(await queries.consumeCaptcha("no-such-ticket", "ABCD"), false);
});
