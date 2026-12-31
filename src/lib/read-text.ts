/**
 * 采集/代理场景统一的响应体读取上限与字符集解码。
 *
 * 放在零依赖的独立模块里，便于 node:test 直接 import 做运行时断言
 * （fetchers.ts 用了无扩展名的相对导入，脱离 Next 解析链在 node --test 下加载不了）。
 */
export const MAX_TEXT_BYTES = 2 * 1024 * 1024;

/** 字符集嗅探只看响应体开头这么多字节（meta / XML 声明都在头部） */
const SNIFF_BYTES = 4096;

/** `gb2312`/`gbk` 实际都按超集 gb18030 解码，避免生僻字/扩展区丢字 */
function normalizeCharset(raw: string): string {
  const label = raw
    .trim()
    .toLowerCase()
    .replace(/^["']+|["']+$/g, "");
  if (!label) return "utf-8";
  if (
    label === "gb2312" ||
    label === "gbk" ||
    label === "gb18030" ||
    label === "x-gbk" ||
    label === "csgb2312"
  ) {
    return "gb18030";
  }
  if (label === "utf8" || label === "utf-8") return "utf-8";
  if (label === "big5" || label === "big5-hkscs" || label === "x-x-big5") return "big5";
  return label;
}

/**
 * 归一并在运行时验证标签：TextDecoder 构造失败（未知/不支持字符集）时回退 utf-8。
 * 返回 null 表示「没有声明」，交给下一级探测继续判断。
 */
function resolveCharset(raw: string | null): string | null {
  if (!raw) return null;
  const label = normalizeCharset(raw);
  try {
    new TextDecoder(label);
    return label;
  } catch {
    return "utf-8";
  }
}

function charsetFromContentType(contentType: string | null): string | null {
  if (!contentType) return null;
  const m = /charset\s*=\s*["']?([^;"'\s]+)/i.exec(contentType);
  return m?.[1] ?? null;
}

function charsetFromBom(bytes: Uint8Array): string | null {
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return "utf-8";
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return "utf-16le";
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) return "utf-16be";
  return null;
}

function charsetFromMarkup(bytes: Uint8Array): string | null {
  const n = Math.min(bytes.length, SNIFF_BYTES);
  // 只看 ASCII 结构（标签/属性名），非 ASCII 字节按 latin1 原样映射不参与匹配
  let head = "";
  for (let i = 0; i < n; i++) head += String.fromCharCode(bytes[i]);

  // <meta charset="gb2312"> 与 <meta http-equiv="Content-Type" content="text/html; charset=gbk">
  const meta = /<meta\b[^>]*?\bcharset\s*=\s*["']?\s*([a-z0-9][a-z0-9._:-]*)/i.exec(head);
  if (meta?.[1]) return meta[1];

  const xml = /<\?xml\b[^>]*?\bencoding\s*=\s*["']\s*([a-z0-9][a-z0-9._:-]*)/i.exec(head);
  if (xml?.[1]) return xml[1];
  return null;
}

/**
 * 字符集探测：① content-type 响应头 → ② BOM → ③ 前 4KB 里的 meta / XML 声明 → ④ 默认 utf-8。
 * 始终返回一个可用的 TextDecoder 标签；非法声明回退 utf-8，绝不抛错。
 */
export function detectCharset(contentType: string | null, bytes: Uint8Array): string {
  const fromHeader = resolveCharset(charsetFromContentType(contentType));
  if (fromHeader) return fromHeader;

  const fromBom = charsetFromBom(bytes);
  if (fromBom) return resolveCharset(fromBom) ?? "utf-8";

  const fromMarkup = resolveCharset(charsetFromMarkup(bytes));
  if (fromMarkup) return fromMarkup;

  return "utf-8";
}

/** 按探测到的字符集解码字节；解码/构造异常一律回退 utf-8，不得把采集打挂 */
export function decodeTextBytes(bytes: Uint8Array, contentType: string | null): string {
  if (!bytes || bytes.byteLength === 0) return "";
  const charset = detectCharset(contentType, bytes);
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    try {
      return new TextDecoder("utf-8").decode(bytes);
    } catch {
      return "";
    }
  }
}

/** 逐块读响应体：恶意源站用 chunked 大响应能直接把 Node 进程打爆 */
export async function readTextLimited(res: Response): Promise<string> {
  const contentType = res.headers?.get?.("content-type") ?? null;

  // 单测注入的 fetch 桩可能只实现 text()，没有流；回退分支同样要限长
  if (!res.body) {
    // 真 Response(null) 也走这里：有 arrayBuffer 时按字节探测（空响应返回空串）
    if (typeof res.arrayBuffer === "function") {
      let bytes: Uint8Array | null = null;
      try {
        bytes = new Uint8Array(await res.arrayBuffer());
      } catch {
        bytes = null;
      }
      if (bytes) {
        if (bytes.byteLength > MAX_TEXT_BYTES) {
          throw new Error("响应体超过 2MB，已中止");
        }
        return decodeTextBytes(bytes, contentType);
      }
    }
    const text = await res.text();
    if (Buffer.byteLength(text) > MAX_TEXT_BYTES) {
      throw new Error("响应体超过 2MB，已中止");
    }
    return text;
  }

  // 字符集声明可能在 BOM/meta 里，必须先收齐字节再统一解码；
  // 限长仍在流式读取过程中实时判定，超限立刻 cancel，不会先把大响应读进内存
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > MAX_TEXT_BYTES) {
      await reader.cancel().catch(() => {});
      throw new Error("响应体超过 2MB，已中止");
    }
    chunks.push(value);
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return decodeTextBytes(bytes, contentType);
}
