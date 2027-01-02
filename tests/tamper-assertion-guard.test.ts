/**
 * #72 永久护栏：禁止「末位字符篡改」型负测。
 *
 * 对令牌/签名/MAC 做 `x.slice(0, -1) + <末位}`（固定字符或动态分支）篡改有两类假红：
 * 1. 固定字符恰好等于原末位（hex 1/16 概率，BUG经验录 #40、#72）；
 * 2. base64url 摘要末位字符只含 2 个有效位（其余为填充位），换字符不一定改变解码后的字节，
 *    篡改后的令牌仍能通过 HMAC（本护栏落地时在 /link 签名令牌测试实测复现）。
 * 因此本护栏扫描 tests/ 与 scripts/ 的可执行代码（先剔除注释），禁止用 `.slice(0, -1)`
 * 替换末位来做篡改；正确写法是翻转签名段的首个字符（如 `flip(sig, 0)`，全位有效且恒定改变）。
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** 模板写法：`${x.slice(0, -1)}0` 追加固定字母数字。 */
const FIXED_TAIL_TEMPLATE = /\.slice\(0,\s*-1\)\s*\}\s*([0-9A-Za-z])(?![0-9A-Za-z_$])/g;
/** 模板写法：`${x.slice(0, -1)}${expr}` 追加动态字符。 */
const DYNAMIC_TAIL_TEMPLATE = /\.slice\(0,\s*-1\)\s*\}\s*\$\{/g;
/** 拼接写法：`x.slice(0, -1) + "0"` / `+ 'a'` 追加固定字母数字。 */
const FIXED_TAIL_CONCAT = /\.slice\(0,\s*-1\)\s*\+\s*(["'])([0-9A-Za-z])\1/g;
/** 拼接写法：`x.slice(0, -1) + expr` 追加动态字符。 */
const DYNAMIC_TAIL_CONCAT = /\.slice\(0,\s*-1\)\s*\+\s*[A-Za-z_$(]/g;

const PATTERNS = [
  FIXED_TAIL_TEMPLATE,
  DYNAMIC_TAIL_TEMPLATE,
  FIXED_TAIL_CONCAT,
  DYNAMIC_TAIL_CONCAT,
];

/** 字符串感知地剔除注释，避免说明文字/注释被误判，同时保留模板字符串内容。 */
function stripComments(src: string): string {
  let out = "";
  let state: null | "'" | '"' | "`" | "//" | "/*" = null;
  for (let i = 0; i < src.length; i += 1) {
    const c = src[i];
    const n = src[i + 1];
    if (state === "'" || state === '"' || state === "`") {
      if (c === "\\") {
        out += c + (n ?? "");
        i += 1;
        continue;
      }
      if (c === state) state = null;
      out += c;
      continue;
    }
    if (state === "//") {
      if (c === "\n") {
        state = null;
        out += c;
      } else {
        out += " ";
      }
      continue;
    }
    if (state === "/*") {
      if (c === "*" && n === "/") {
        state = null;
        out += "  ";
        i += 1;
      } else {
        out += c === "\n" ? "\n" : " ";
      }
      continue;
    }
    if (c === "/" && n === "/") {
      state = "//";
      out += "  ";
      i += 1;
      continue;
    }
    if (c === "/" && n === "*") {
      state = "/*";
      out += "  ";
      i += 1;
      continue;
    }
    if (c === "'" || c === '"' || c === "`") state = c;
    out += c;
  }
  return out;
}

function findFixedTailTamper(src: string): string[] {
  const code = stripComments(src);
  const hits: string[] = [];
  for (const pattern of PATTERNS) {
    pattern.lastIndex = 0;
    for (const m of code.matchAll(pattern)) {
      hits.push(m[0]);
    }
  }
  return hits;
}

function collectFiles(dir: string, filter: (name: string) => boolean): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) {
      out.push(...collectFiles(full, filter));
    } else if (filter(name)) {
      out.push(full);
    }
  }
  return out;
}

test("自检：检测器能抓到固定/动态末位篡改，并放行非篡改写法与非法字符", () => {
  // 用变量拼接样本，避免护栏扫描到自身包含的违禁字面量
  const S = ".slice(0, -1)";
  const badTemplate = `const t = \`\${token${S}}0\`;`;
  const badConcat = `const t = raw${S} + "a";`;
  const badDynamicTemplate = `const t = \`\${token${S}}\${flipped}\`;`;
  const badDynamicConcat = `const t = raw${S} + flipped;`;
  assert.equal(findFixedTailTamper(badTemplate).length, 1);
  assert.equal(findFixedTailTamper(badConcat).length, 1);
  assert.equal(findFixedTailTamper(badDynamicTemplate).length, 1, "动态分支模板也必须拦截");
  assert.equal(findFixedTailTamper(badDynamicConcat).length, 1, "动态分支拼接也必须拦截");
  const goodMiddleFlip = `const tampered = \`\${token.slice(0, dot + 1)}\${token[dot + 1] === "0" ? "1" : "0"}\${token.slice(dot + 2)}\`;`;
  assert.equal(findFixedTailTamper(goodMiddleFlip).length, 0, "翻转签名中间字符不得误报");
  const goodInvalidChar = `const t = \`\${token${S}}!\`; \`\${u${S}}+\`;`;
  assert.equal(findFixedTailTamper(goodInvalidChar).length, 0, "目标字符集外的非法字符不得误报");
  assert.equal(findFixedTailTamper(`const arr = v.steps${S}; // 数组切片不是字符串篡改`).length, 0);
  assert.equal(
    findFixedTailTamper(`// \`\${x${S}}0\` 注释里的示例不算违规`).length,
    0,
    "注释不得误报"
  );
});

test("全库扫描：tests/ 与 scripts/ 不得出现末位字符篡改断言", () => {
  const files = [
    ...collectFiles(path.join(ROOT, "tests"), (n) => n.endsWith(".ts") || n.endsWith(".mjs")),
    ...collectFiles(path.join(ROOT, "scripts"), (n) => n.endsWith(".mjs") || n.endsWith(".ts")),
  ];
  assert.ok(files.length > 100, `扫描文件数异常：${files.length}`);
  assert.ok(
    files.some((f) => f.endsWith(path.join("tests", "visitor-proof.test.ts"))),
    "必须覆盖已知 flake 来源文件"
  );
  const violations: string[] = [];
  const selfPath = path.join(ROOT, "tests", "tamper-assertion-guard.test.ts");
  for (const file of files) {
    // 本护栏文件含检测器自测样本与正则字面量（非篡改断言），用自检用例证伪检测器本身。
    if (file === selfPath) continue;
    const hits = findFixedTailTamper(readFileSync(file, "utf8"));
    for (const hit of hits)
      violations.push(`${path.relative(ROOT, file).replace(/\\/g, "/")}: ${hit}`);
  }
  assert.deepEqual(
    violations,
    [],
    `发现末位字符篡改，请改为翻转签名段首个字符（如 flip(sig, 0)）：\n${violations.join("\n")}`
  );
});

test("回归锚：已知令牌测试均翻转签名段首个字符，不再改动末位", () => {
  const visitor = readFileSync(path.join(ROOT, "tests", "visitor-proof.test.ts"), "utf8");
  assert.match(visitor, /token\[dot \+ 1\] === "0" \? "1" : "0"/);
  assert.match(visitor, /token\.slice\(0, dot \+ 1\)/);
  const captcha = readFileSync(path.join(ROOT, "tests", "captcha-hardening.test.ts"), "utf8");
  const oauth = readFileSync(path.join(ROOT, "tests", "oauth-login.test.ts"), "utf8");
  const link = readFileSync(path.join(ROOT, "tests", "affiliate-link-guard.test.ts"), "utf8");
  for (const [name, src] of [
    ["captcha-hardening", captcha],
    ["oauth-login", oauth],
    ["affiliate-link-guard", link],
  ] as const) {
    assert.match(src, /\[dot \+ 1\]/, `${name} 必须翻转签名段首个字符`);
    assert.match(src, /slice\(dot \+ 2\)/, `${name} 必须保留签名其余部分`);
  }
});

test("自登记：scripts.test 清单包含本护栏", () => {
  const pkg = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8"));
  const entries = String(pkg.scripts.test).trim().split(/\s+/);
  assert.ok(entries.includes("tests/tamper-assertion-guard.test.ts"));
});
