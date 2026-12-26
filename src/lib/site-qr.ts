/** 纯函数 QR Code Model 2（ISO/IEC 18004）字节模式编码器，供 SSR 与单测直接调用。 */

export const SITE_QR_URL = "https://xianbaoju.com/";

export type QrEcc = "L" | "M" | "Q" | "H";

const MIN_VERSION = 1;
const MAX_VERSION = 10;

/** 格式信息中的纠错等级编码：L=01, M=00, Q=11, H=10。 */
const ECC_FORMAT_BITS: Record<QrEcc, number> = { L: 1, M: 0, Q: 3, H: 2 };

/** ISO/IEC 18004 表 9：每块纠错码字数，索引为版本号。 */
const EC_CODEWORDS_PER_BLOCK: Record<QrEcc, readonly number[]> = {
  L: [-1, 7, 10, 15, 20, 26, 18, 20, 24, 30, 18],
  M: [-1, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26],
  Q: [-1, 13, 22, 18, 26, 18, 24, 18, 22, 20, 24],
  H: [-1, 17, 28, 22, 16, 22, 28, 26, 26, 24, 28],
};

/** ISO/IEC 18004 表 9：纠错块数，索引为版本号。 */
const NUM_ERROR_CORRECTION_BLOCKS: Record<QrEcc, readonly number[]> = {
  L: [-1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 4],
  M: [-1, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5],
  Q: [-1, 1, 1, 2, 2, 4, 4, 6, 6, 8, 8],
  H: [-1, 1, 1, 2, 4, 4, 4, 5, 6, 8, 8],
};

/** GF(256) 指数/对数表，本原多项式 0x11D。 */
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
for (let i = 0, x = 1; i < 255; i++) {
  GF_EXP[i] = x;
  GF_LOG[x] = i;
  x <<= 1;
  if (x & 0x100) x ^= 0x11d;
}
for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];

function gfMultiply(a: number, b: number): number {
  return a === 0 || b === 0 ? 0 : GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

/** 生成 RS 除式系数（不含最高次项 1），按降幂排列。 */
function rsDivisor(degree: number): Uint8Array {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1);
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMultiply(poly[j], GF_EXP[i]);
    }
    poly = next;
  }
  return poly.subarray(1);
}

/** 计算 Reed-Solomon 纠错码字。 */
function rsRemainder(data: Uint8Array, degree: number): Uint8Array {
  const divisor = rsDivisor(degree);
  const remainder = new Uint8Array(degree);
  for (const byte of data) {
    const factor = byte ^ remainder[0];
    remainder.copyWithin(0, 1);
    remainder[degree - 1] = 0;
    for (let i = 0; i < degree; i++) remainder[i] ^= gfMultiply(divisor[i], factor);
  }
  return remainder;
}

/** 手动 UTF-8 编码，不依赖 TextEncoder / Buffer 等运行时对象。 */
function toUtf8Bytes(text: string): number[] {
  const bytes: number[] = [];
  for (let i = 0; i < text.length; i++) {
    let codePoint = text.charCodeAt(i);
    if (codePoint >= 0xd800 && codePoint <= 0xdbff) {
      const low = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (low < 0xdc00 || low > 0xdfff) {
        throw new Error("QR code text contains an unpaired UTF-16 surrogate");
      }
      codePoint = (codePoint - 0xd800) * 0x400 + (low - 0xdc00) + 0x10000;
      i++;
    } else if (codePoint >= 0xdc00 && codePoint <= 0xdfff) {
      throw new Error("QR code text contains an unpaired UTF-16 surrogate");
    }
    if (codePoint < 0x80) {
      bytes.push(codePoint);
    } else if (codePoint < 0x800) {
      bytes.push(0xc0 | (codePoint >> 6), 0x80 | (codePoint & 0x3f));
    } else if (codePoint < 0x10000) {
      bytes.push(
        0xe0 | (codePoint >> 12),
        0x80 | ((codePoint >> 6) & 0x3f),
        0x80 | (codePoint & 0x3f)
      );
    } else {
      bytes.push(
        0xf0 | (codePoint >> 18),
        0x80 | ((codePoint >> 12) & 0x3f),
        0x80 | ((codePoint >> 6) & 0x3f),
        0x80 | (codePoint & 0x3f)
      );
    }
  }
  return bytes;
}

/** 数据区原始模块数（不含格式、版本信息之外的功能图形）。 */
function rawDataModules(version: number): number {
  let result = (16 * version + 128) * version + 64;
  if (version >= 2) {
    const numAlign = Math.floor(version / 7) + 2;
    result -= (25 * numAlign - 10) * numAlign - 55;
    if (version >= 7) result -= 36;
  }
  return result;
}

function dataCodewordsCapacity(version: number, ecc: QrEcc): number {
  const totalCodewords = Math.floor(rawDataModules(version) / 8);
  const ecTotal = EC_CODEWORDS_PER_BLOCK[ecc][version] * NUM_ERROR_CORRECTION_BLOCKS[ecc][version];
  return totalCodewords - ecTotal;
}

function maxByteCapacity(version: number, ecc: QrEcc): number {
  const countBits = version <= 9 ? 8 : 16;
  return Math.floor((dataCodewordsCapacity(version, ecc) * 8 - 4 - countBits) / 8);
}

function appendBits(bits: number[], value: number, length: number): void {
  for (let i = length - 1; i >= 0; i--) bits.push((value >>> i) & 1);
}

/** 字节模式编码 + 终止符 + 对齐补零 + 0xEC/0x11 交替填充。 */
function encodeDataCodewords(version: number, ecc: QrEcc, bytes: number[]): number[] {
  const capacity = dataCodewordsCapacity(version, ecc);
  const countBits = version <= 9 ? 8 : 16;
  const bits: number[] = [];
  appendBits(bits, 0b0100, 4);
  appendBits(bits, bytes.length, countBits);
  for (const byte of bytes) appendBits(bits, byte, 8);

  appendBits(bits, 0, Math.min(4, capacity * 8 - bits.length));
  while (bits.length % 8 !== 0) bits.push(0);

  const codewords: number[] = [];
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0;
    for (let j = 0; j < 8; j++) byte = (byte << 1) | bits[i + j];
    codewords.push(byte);
  }
  for (let pad = 0xec; codewords.length < capacity; pad ^= 0xec ^ 0x11) {
    codewords.push(pad);
  }
  return codewords;
}

/** 按块切分数据、追加 RS 纠错码字，再按标准顺序交织。 */
function interleaveCodewords(version: number, ecc: QrEcc, bytes: number[]): number[] {
  const ecPerBlock = EC_CODEWORDS_PER_BLOCK[ecc][version];
  const numBlocks = NUM_ERROR_CORRECTION_BLOCKS[ecc][version];
  const data = encodeDataCodewords(version, ecc, bytes);

  const totalCodewords = data.length + ecPerBlock * numBlocks;
  const shortBlockLength = Math.floor(totalCodewords / numBlocks);
  const numLongBlocks = totalCodewords % numBlocks;
  const numShortBlocks = numBlocks - numLongBlocks;
  const shortDataLength = shortBlockLength - ecPerBlock;

  const dataBlocks: Uint8Array[] = [];
  const eccBlocks: Uint8Array[] = [];
  let offset = 0;
  for (let i = 0; i < numBlocks; i++) {
    const dataLength = shortDataLength + (i < numShortBlocks ? 0 : 1);
    const block = new Uint8Array(data.slice(offset, offset + dataLength));
    offset += dataLength;
    dataBlocks.push(block);
    eccBlocks.push(rsRemainder(block, ecPerBlock));
  }

  const result: number[] = [];
  for (let i = 0; i <= shortDataLength; i++) {
    for (let b = 0; b < numBlocks; b++) {
      if (i < dataBlocks[b].length) result.push(dataBlocks[b][i]);
    }
  }
  for (let i = 0; i < ecPerBlock; i++) {
    for (let b = 0; b < numBlocks; b++) result.push(eccBlocks[b][i]);
  }
  return result;
}

function createGrid(size: number): { modules: boolean[][]; isFunction: boolean[][] } {
  return {
    modules: Array.from({ length: size }, () => Array<boolean>(size).fill(false)),
    isFunction: Array.from({ length: size }, () => Array<boolean>(size).fill(false)),
  };
}

function drawFunctionPatterns(version: number): {
  modules: boolean[][];
  isFunction: boolean[][];
} {
  const size = version * 4 + 17;
  const { modules, isFunction } = createGrid(size);

  const setFunction = (x: number, y: number, dark: boolean): void => {
    modules[y][x] = dark;
    isFunction[y][x] = true;
  };

  // 三个 7x7 定位图形 + 1 模块分隔符
  for (const [cx, cy] of [
    [3, 3],
    [size - 4, 3],
    [3, size - 4],
  ]) {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const x = cx + dx;
        const y = cy + dy;
        if (x < 0 || x >= size || y < 0 || y >= size) continue;
        const dist = Math.max(Math.abs(dx), Math.abs(dy));
        setFunction(x, y, dist !== 2 && dist !== 4);
      }
    }
  }

  // 时序图形
  for (let i = 8; i < size - 8; i++) {
    if (!isFunction[6][i]) setFunction(i, 6, i % 2 === 0);
    if (!isFunction[i][6]) setFunction(6, i, i % 2 === 0);
  }

  // 校正图形（版本 2 起）
  if (version >= 2) {
    const numAlign = Math.floor(version / 7) + 2;
    const last = size - 7;
    const step = Math.ceil((last - 6) / (numAlign - 1) / 2) * 2;
    const positions = Array.from({ length: numAlign }, (_, i) => 6 + i * step);
    positions[numAlign - 1] = last;
    for (let i = 0; i < numAlign; i++) {
      for (let j = 0; j < numAlign; j++) {
        if (
          (i === 0 && j === 0) ||
          (i === 0 && j === numAlign - 1) ||
          (i === numAlign - 1 && j === 0)
        ) {
          continue;
        }
        const cx = positions[j];
        const cy = positions[i];
        for (let dy = -2; dy <= 2; dy++) {
          for (let dx = -2; dx <= 2; dx++) {
            setFunction(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
          }
        }
      }
    }
  }

  // 预留格式信息区域与暗模块
  for (let i = 0; i <= 8; i++) {
    if (!isFunction[8][i]) setFunction(i, 8, false);
    if (!isFunction[i][8]) setFunction(8, i, false);
  }
  for (let i = 0; i < 8; i++) {
    setFunction(size - 1 - i, 8, false);
    setFunction(8, size - 1 - i, false);
  }
  setFunction(8, size - 8, true);

  // 版本信息（版本 7 起，BCH(18,6) 生成多项式 0x1F25）
  if (version >= 7) {
    let remainder = version;
    for (let i = 0; i < 12; i++) remainder = (remainder << 1) ^ ((remainder >>> 11) * 0x1f25);
    const bits = (version << 12) | remainder;
    for (let i = 0; i < 18; i++) {
      const dark = ((bits >>> i) & 1) !== 0;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setFunction(a, b, dark);
      setFunction(b, a, dark);
    }
  }

  return { modules, isFunction };
}

function drawFormatBits(modules: boolean[][], ecc: QrEcc, mask: number): void {
  const size = modules.length;
  const data = (ECC_FORMAT_BITS[ecc] << 3) | mask;
  let remainder = data;
  for (let i = 0; i < 10; i++) remainder = (remainder << 1) ^ ((remainder >>> 9) * 0x537);
  const bits = ((data << 10) | remainder) ^ 0x5412;
  const bit = (i: number): boolean => ((bits >>> i) & 1) !== 0;

  for (let i = 0; i <= 5; i++) modules[i][8] = bit(i);
  modules[7][8] = bit(6);
  modules[8][8] = bit(7);
  modules[8][7] = bit(8);
  for (let i = 9; i < 15; i++) modules[8][14 - i] = bit(i);

  for (let i = 0; i < 8; i++) modules[8][size - 1 - i] = bit(i);
  for (let i = 8; i < 15; i++) modules[size - 15 + i][8] = bit(i);
  modules[size - 8][8] = true;
}

function drawCodewords(modules: boolean[][], isFunction: boolean[][], data: number[]): void {
  const size = modules.length;
  let index = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      const upward = ((right + 1) & 2) === 0;
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        const y = upward ? size - 1 - vert : vert;
        if (!isFunction[y][x] && index < data.length * 8) {
          modules[y][x] = ((data[index >>> 3] >>> (7 - (index & 7))) & 1) !== 0;
          index++;
        }
      }
    }
  }
}

function maskCondition(mask: number, x: number, y: number): boolean {
  const xy = x * y;
  switch (mask) {
    case 0:
      return (x + y) % 2 === 0;
    case 1:
      return y % 2 === 0;
    case 2:
      return x % 3 === 0;
    case 3:
      return (x + y) % 3 === 0;
    case 4:
      return (Math.floor(y / 2) + Math.floor(x / 3)) % 2 === 0;
    case 5:
      return (xy % 2) + (xy % 3) === 0;
    case 6:
      return ((xy % 2) + (xy % 3)) % 2 === 0;
    case 7:
      return (((x + y) % 2) + (xy % 3)) % 2 === 0;
    default:
      throw new Error(`Invalid QR mask: ${mask}`);
  }
}

function finderPenaltyAddHistory(runLength: number, history: number[], size: number): void {
  let length = runLength;
  if (history[0] === 0) length += size;
  history.pop();
  history.unshift(length);
}

function finderPenaltyCountPatterns(history: number[]): number {
  const n = history[1];
  const core =
    n > 0 && history[2] === n && history[3] === n * 3 && history[4] === n && history[5] === n;
  return (
    (core && history[0] >= n * 4 && history[6] >= n ? 1 : 0) +
    (core && history[6] >= n * 4 && history[0] >= n ? 1 : 0)
  );
}

/** ISO/IEC 18004 8.8.2 的四条掩码惩罚规则。 */
function penaltyScore(modules: boolean[][]): number {
  const size = modules.length;
  let score = 0;

  const scoreLine = (read: (i: number) => boolean): void => {
    let runColor = false;
    let runLength = 0;
    const history = [0, 0, 0, 0, 0, 0, 0];
    for (let i = 0; i < size; i++) {
      const dark = read(i);
      if (dark === runColor) {
        runLength++;
        if (runLength === 5) score += 3;
        else if (runLength > 5) score += 1;
      } else {
        finderPenaltyAddHistory(runLength, history, size);
        if (!runColor) score += finderPenaltyCountPatterns(history) * 40;
        runColor = dark;
        runLength = 1;
      }
    }
    if (runColor) {
      finderPenaltyAddHistory(runLength, history, size);
      runLength = 0;
    }
    finderPenaltyAddHistory(runLength + size, history, size);
    score += finderPenaltyCountPatterns(history) * 40;
  };

  for (let y = 0; y < size; y++) scoreLine((x) => modules[y][x]);
  for (let x = 0; x < size; x++) scoreLine((y) => modules[y][x]);

  // 规则 2：任意同色 2x2 块
  for (let y = 0; y < size - 1; y++) {
    for (let x = 0; x < size - 1; x++) {
      const color = modules[y][x];
      if (
        color === modules[y][x + 1] &&
        color === modules[y + 1][x] &&
        color === modules[y + 1][x + 1]
      ) {
        score += 3;
      }
    }
  }

  let dark = 0;
  for (const row of modules) for (const cell of row) if (cell) dark++;
  const total = size * size;
  const k = Math.max(0, Math.floor((Math.abs(dark * 20 - total * 10) + total - 1) / total) - 1);
  score += k * 10;
  return score;
}

/** 真正的 ISO/IEC 18004 QR Code Model 2 编码：返回不含 quiet zone 的方阵，true 为深色模块。 */
export function encodeQrMatrix(text: string, ecc: QrEcc = "M"): boolean[][] {
  if (typeof text !== "string" || text.length === 0) {
    throw new Error("QR code text must be a non-empty string");
  }
  if (!Object.prototype.hasOwnProperty.call(ECC_FORMAT_BITS, ecc)) {
    throw new Error(`Unsupported QR error correction level: ${String(ecc)}`);
  }

  const bytes = toUtf8Bytes(text);
  let version = -1;
  for (let v = MIN_VERSION; v <= MAX_VERSION; v++) {
    if (bytes.length <= maxByteCapacity(v, ecc)) {
      version = v;
      break;
    }
  }
  if (version === -1) {
    const maxBytes = maxByteCapacity(MAX_VERSION, ecc);
    throw new Error(
      `QR code capacity exceeded: ${bytes.length} UTF-8 bytes do not fit in versions ${MIN_VERSION}-${MAX_VERSION} with ECC ${ecc} (max ${maxBytes} bytes)`
    );
  }

  const codewords = interleaveCodewords(version, ecc, bytes);
  const { modules: base, isFunction } = drawFunctionPatterns(version);
  drawCodewords(base, isFunction, codewords);

  let best: boolean[][] | null = null;
  let bestScore = Infinity;
  for (let mask = 0; mask < 8; mask++) {
    const candidate = base.map((row) => row.slice());
    for (let y = 0; y < candidate.length; y++) {
      for (let x = 0; x < candidate.length; x++) {
        if (!isFunction[y][x] && maskCondition(mask, x, y)) candidate[y][x] = !candidate[y][x];
      }
    }
    drawFormatBits(candidate, ecc, mask);
    const score = penaltyScore(candidate);
    if (score < bestScore) {
      bestScore = score;
      best = candidate;
    }
  }
  return best as boolean[][];
}

/** 生成自包含 SVG：白色底 + 单个 path 绘制深色模块，无脚本/外链/内联事件。 */
export function buildSiteQrSvg(
  text: string = SITE_QR_URL,
  opts: { size?: number; margin?: number; ecc?: QrEcc } = {}
): string {
  const { size = 160, margin = 4, ecc = "M" } = opts;
  if (!Number.isFinite(size) || size <= 0) throw new Error("QR SVG size must be a positive number");
  if (!Number.isInteger(margin) || margin < 0) {
    throw new Error("QR SVG margin must be a non-negative integer");
  }

  const matrix = encodeQrMatrix(text, ecc);
  const dimension = matrix.length + margin * 2;
  const segments: string[] = [];
  for (let y = 0; y < matrix.length; y++) {
    for (let x = 0; x < matrix.length; x++) {
      if (matrix[y][x]) segments.push(`M${x + margin} ${y + margin}h1v1h-1z`);
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${dimension} ${dimension}" role="img" aria-label="扫码打开线报局首页"><rect width="${dimension}" height="${dimension}" fill="#fff"/><path d="${segments.join("")}" fill="#000"/></svg>`;
}

/** SSR 安全的 SVG data URL，不使用 Buffer/btoa。 */
export function siteQrDataUrl(text: string = SITE_QR_URL): string {
  return `data:image/svg+xml,${encodeURIComponent(buildSiteQrSvg(text))}`;
}
