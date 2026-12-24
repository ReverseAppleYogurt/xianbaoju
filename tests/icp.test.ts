import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  ICP_NUMBER,
  ICP_NUMBER_FALLBACK,
  ICP_QUERY_URL,
  MPS_QUERY_URL,
  MPS_RECORD_NUMBER,
  resolveIcpNumber,
} from "../src/lib/site-config.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const readSource = (relative: string) => fs.readFileSync(path.join(ROOT, relative), "utf8");

test("未配置 env 时展示真实备案号，工信部查询入口固定", () => {
  assert.equal(ICP_QUERY_URL, "https://beian.miit.gov.cn/");
  assert.equal(ICP_NUMBER_FALLBACK, "闽ICP备2026049182号-1");
  assert.equal(resolveIcpNumber(undefined), ICP_NUMBER_FALLBACK);
  assert.equal(resolveIcpNumber(""), ICP_NUMBER_FALLBACK);
  assert.equal(resolveIcpNumber("   "), ICP_NUMBER_FALLBACK);
  assert.equal(ICP_NUMBER, resolveIcpNumber(process.env.NEXT_PUBLIC_ICP_NUMBER));
  // 直接读取静态 env 属性，确保 Next build 能内联 NEXT_PUBLIC_ICP_NUMBER
  assert.match(
    readSource("src/lib/site-config.ts"),
    /resolveIcpNumber\(process\.env\.NEXT_PUBLIC_ICP_NUMBER\)/
  );
});

test("同号 env（含首尾空白）归一为真实号", () => {
  for (const raw of [
    "闽ICP备2026049182号-1",
    " 闽ICP备2026049182号-1 ",
    "\t闽ICP备2026049182号-1\n",
  ]) {
    assert.equal(resolveIcpNumber(raw), ICP_NUMBER_FALLBACK, raw);
  }
});

test("非法、占位或异号 env 一律回落真实备案号", () => {
  for (const raw of [
    "京ICP备12345678号-2",
    "粤ICP备87654321号",
    "示例ICP备12345678号-1",
    "待填",
    "备案办理中",
    "ICP备2026049182号-1",
    "闽icp备2026049182号-1",
    "闽ICP备2026049182号-",
    "闽ICP备2026049182号-abc",
    "闽ICP备2026049182号-1<script>",
    "https://beian.miit.gov.cn/",
  ]) {
    assert.equal(resolveIcpNumber(raw), ICP_NUMBER_FALLBACK, raw);
  }
});

test("页脚、关于页与隐私页都把备案号渲染成安全外链，不再隐藏或留占位", () => {
  const displayPoints: Array<[string, string]> = [
    ["src/components/footer.tsx", "ICP 备案："],
    ["src/app/(site)/about/page.tsx", "ICP 备案号："],
    ["src/app/(site)/about/privacy/page.tsx", "备案号："],
  ];

  for (const [file, label] of displayPoints) {
    const source = readSource(file);
    assert.ok(source.includes(label), `${file} 缺少备案号标签`);
    assert.match(source, /href=\{ICP_QUERY_URL\}/, file);
    assert.match(source, /target="_blank"/, file);
    assert.match(source, /rel="nofollow noopener noreferrer"/, file);
    assert.doesNotMatch(source, /\{ICP_NUMBER \?/, file);
    assert.doesNotMatch(source, /备案办理中|待填|审核通过后公示/, file);
  }
});

test("页脚在 ICP 备案之后展示公安备案号并链接官方查询入口", () => {
  assert.equal(MPS_RECORD_NUMBER, "闽公网安备35040002000293号");
  assert.equal(MPS_QUERY_URL, "https://beian.mps.gov.cn/#/query/webSearch?code=35040002000293");
  const source = readSource("src/components/footer.tsx");
  assert.ok(source.includes("{MPS_RECORD_NUMBER}"), "页脚缺少公安备案号");
  assert.match(source, /href=\{MPS_QUERY_URL\}/);
  assert.match(
    source,
    /<a\s+href=\{MPS_QUERY_URL\}\s+target="_blank"\s+rel="nofollow noopener noreferrer"\s*>\s*\{MPS_RECORD_NUMBER\}\s*<\/a>/
  );
  assert.doesNotMatch(source, /\{MPS_RECORD_NUMBER \?/);
  const icpIndex = source.indexOf("ICP 备案：");
  const mpsIndex = source.indexOf("{MPS_RECORD_NUMBER}");
  assert.ok(icpIndex >= 0 && mpsIndex > icpIndex, "公安备案号必须排在 ICP 备案之后");
});

test("新测试已注册进 npm test 清单", () => {
  assert.match(
    readSource("package.json"),
    /tests\/migrations-clean-clicks\.test\.ts tests\/icp\.test\.ts/
  );
});
