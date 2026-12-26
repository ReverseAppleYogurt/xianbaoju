/**
 * 站点二维码契约：QR Code Model 2 结构 + 格式信息 BCH + 安全 SVG（零 DB / 零网络）。
 */
import test from "node:test";
import assert from "node:assert/strict";

import { SITE_QR_URL, encodeQrMatrix, buildSiteQrSvg, siteQrDataUrl } from "../src/lib/site-qr.ts";

type QrMatrix = boolean[][];
type QrEcc = "L" | "M" | "Q" | "H";

const ECC_FORMAT_BITS: Record<QrEcc, number> = { M: 0b00, L: 0b01, H: 0b10, Q: 0b11 };

/** 独立按 QR 规范计算 15 位格式信息：BCH(15,5) 生成多项式 0x537，掩码 XOR 0x5412。 */
function expectedFormatBits(ecc: QrEcc, mask: number): number {
  const data = (ECC_FORMAT_BITS[ecc] << 3) | mask;
  let rem = data << 10;
  for (let bit = 14; bit >= 10; bit -= 1) {
    if ((rem >> bit) & 1) rem ^= 0x537 << (bit - 10);
  }
  return ((data << 10) | rem) ^ 0x5412;
}

/** 从矩阵读出两份格式信息副本（bit0 为最低位）。 */
function readFormatCopies(matrix: QrMatrix): [number, number] {
  const size = matrix.length;
  const first: [number, number][] = [
    [0, 8],
    [1, 8],
    [2, 8],
    [3, 8],
    [4, 8],
    [5, 8],
    [7, 8],
    [8, 8],
    [8, 7],
    [8, 5],
    [8, 4],
    [8, 3],
    [8, 2],
    [8, 1],
    [8, 0],
  ];
  let copy1 = 0;
  for (let i = 0; i < 15; i += 1) {
    if (matrix[first[i][0]][first[i][1]]) copy1 |= 1 << i;
  }
  let copy2 = 0;
  for (let i = 0; i < 8; i += 1) {
    if (matrix[8][size - 1 - i]) copy2 |= 1 << i;
  }
  for (let i = 8; i < 15; i += 1) {
    if (matrix[size - 15 + i][8]) copy2 |= 1 << i;
  }
  return [copy1, copy2];
}

function assertFinderPattern(matrix: QrMatrix, top: number, left: number): void {
  for (let r = 0; r < 7; r += 1) {
    for (let c = 0; c < 7; c += 1) {
      const expected =
        r === 0 || r === 6 || c === 0 || c === 6 || (r >= 2 && r <= 4 && c >= 2 && c <= 4);
      assert.equal(matrix[top + r][left + c], expected, `定位图形 (${top + r},${left + c})`);
    }
  }
  // 定位图形四周 1 模块白边（separator）；k 取 -1..7，不与时序图形（>=8）相交
  for (let k = -1; k <= 7; k += 1) {
    const ring: [number, number][] = [
      [top - 1, left + k],
      [top + 7, left + k],
      [top + k, left - 1],
      [top + k, left + 7],
    ];
    for (const [r, c] of ring) {
      if (r < 0 || c < 0 || r >= matrix.length || c >= matrix.length) continue;
      assert.equal(matrix[r][c], false, `定位图形白边 (${r},${c})`);
    }
  }
}

function assertSafeSvgText(svg: string): void {
  assert.ok(!/<script[\s>]/i.test(svg), "不得含 <script>");
  assert.ok(!/<iframe[\s>]|<foreignObject[\s>]/i.test(svg), "不得含嵌入标签");
  assert.ok(!/javascript:/i.test(svg), "不得含 javascript: 协议");
  assert.ok(!/\son[a-z]+\s*=/i.test(svg), "不得含 on* 事件属性");
  // xmlns="http://www.w3.org/2000/svg" 是命名空间而非外链
  const withoutXmlns = svg.replace(/\bxmlns="http:\/\/www\.w3\.org\/2000\/svg"/g, "");
  assert.ok(!/https?:\/\//.test(withoutXmlns), "不得含 http/https 外链");
}

test("SITE_QR_URL 固定为 https://xianbaoju.com/", () => {
  assert.equal(SITE_QR_URL, "https://xianbaoju.com/");
});

test("encodeQrMatrix(SITE_QR_URL) 为方阵且符合 QR 版本 2（25×25）结构", () => {
  const matrix = encodeQrMatrix(SITE_QR_URL);
  assert.ok(Array.isArray(matrix), "必须返回二维数组");
  const size = matrix.length;
  assert.equal(size, matrix[0].length, "必须是方阵");
  assert.equal(size % 4, 1, "QR 尺寸须满足 21+4*(version-1)");
  const version = (size - 17) / 4;
  assert.ok(version >= 1 && version <= 40);
  assert.equal(size, 25, "22 字节 URL 在默认 ECC=M 下应选用版本 2（25×25）");
  for (const row of matrix) {
    assert.equal(row.length, size);
    for (const cell of row) assert.equal(typeof cell, "boolean");
  }

  assertFinderPattern(matrix, 0, 0);
  assertFinderPattern(matrix, 0, size - 7);
  assertFinderPattern(matrix, size - 7, 0);

  // 第 6 行 / 第 6 列时序图形：从坐标 8 起偶数为深色、奇数为浅色
  for (let i = 8; i <= size - 9; i += 1) {
    assert.equal(matrix[6][i], i % 2 === 0, `时序图形第 6 行 (6,${i})`);
    assert.equal(matrix[i][6], i % 2 === 0, `时序图形第 6 列 (${i},6)`);
  }
});

test("格式信息位与 ECC=M 及所用掩码一致（独立 BCH 0x537 / XOR 0x5412 校验）", () => {
  const matrix = encodeQrMatrix(SITE_QR_URL);
  const [copy1, copy2] = readFormatCopies(matrix);
  assert.equal(copy1, copy2, "两份格式信息副本应一致");

  const validForM = Array.from({ length: 8 }, (_, mask) => expectedFormatBits("M", mask));
  assert.ok(
    validForM.includes(copy1),
    `格式信息 0x${copy1.toString(16)} 与 ECC=M 的 8 种掩码均不匹配`
  );
  const allValid = (["L", "M", "Q", "H"] as const).flatMap((ecc) =>
    Array.from({ length: 8 }, (_, mask) => expectedFormatBits(ecc, mask))
  );
  assert.ok(allValid.includes(copy1), "格式信息 BCH 校验失败");
  const version = (matrix.length - 17) / 4;
  assert.equal(matrix[4 * version + 9][8], true, "固定黑模块缺失");
});

test("buildSiteQrSvg() 默认参数输出安全内联 SVG", () => {
  const svg = buildSiteQrSvg();
  assert.ok(typeof svg === "string" && svg.includes("<svg"));
  assert.ok(svg.includes("viewBox="), "必须包含 viewBox");
  assert.ok(
    /<rect\b[^>]*\bfill="#(?:fff|ffffff|white)"|<rect\b[^>]*\bfill="white"/i.test(svg),
    "必须包含白底 rect"
  );
  assert.ok(
    /<(?:path|rect)\b[^>]*\bfill="#(?:000|000000|111|111111|1[0-9a-f]{5}|2[0-9a-f]{5})"|<(?:path|rect)\b[^>]*\bfill="black"/i.test(
      svg
    ),
    "必须包含深色模块 path 或 rect"
  );
  assert.ok(svg.includes('aria-label="扫码打开线报局首页"'));
  assertSafeSvgText(svg);
});

test("siteQrDataUrl() 返回可解码的安全 SVG data URL", () => {
  const dataUrl = siteQrDataUrl();
  const prefix = "data:image/svg+xml,";
  assert.ok(dataUrl.startsWith(prefix), "必须以 data:image/svg+xml, 开头");
  const decoded = decodeURIComponent(dataUrl.slice(prefix.length));
  assert.ok(decoded.includes("<svg") && decoded.includes("</svg>"), "解码后必须是完整 SVG");
  assertSafeSvgText(decoded);
});

test("边界：空串与超长文本抛错，同输入确定且不同文本矩阵不同", () => {
  assert.throws(() => encodeQrMatrix(""), "空串必须抛错");
  assert.throws(() => encodeQrMatrix("A".repeat(3000)), "超出 QR 最大容量必须抛错");
  assert.throws(() => buildSiteQrSvg(""), "空串必须抛错");
  assert.throws(() => siteQrDataUrl(""), "空串必须抛错");

  const first = encodeQrMatrix(SITE_QR_URL);
  const second = encodeQrMatrix(SITE_QR_URL);
  assert.deepEqual(first, second, "同输入两次结果必须一致");
  const other = encodeQrMatrix("https://xianbaoju.com/about");
  assert.notDeepEqual(first, other, "不同文本必须产生不同矩阵");
});

test("不同 ECC 等级 L/M/Q/H 均可用且产生不同矩阵", () => {
  const eccs: QrEcc[] = ["L", "M", "Q", "H"];
  const serialized = eccs.map((ecc) => JSON.stringify(encodeQrMatrix(SITE_QR_URL, ecc)));
  for (const item of serialized) {
    const matrix = JSON.parse(item) as QrMatrix;
    assert.equal(matrix.length, matrix[0].length);
    assert.equal(matrix.length % 4, 1);
  }
  assert.equal(new Set(serialized).size, 4, "不同 ECC 应产生不同矩阵");
  const custom = buildSiteQrSvg(SITE_QR_URL, { size: 200, margin: 2, ecc: "H" });
  assert.ok(custom.includes("<svg"));
  assertSafeSvgText(custom);
});
