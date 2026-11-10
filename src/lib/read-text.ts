/**
 * 采集/代理场景统一的响应体读取上限。
 *
 * 放在零依赖的独立模块里，便于 node:test 直接 import 做运行时断言
 * （fetchers.ts 用了无扩展名的相对导入，脱离 Next 解析链在 node --test 下加载不了）。
 */
export const MAX_TEXT_BYTES = 2 * 1024 * 1024;

/** 逐块读响应体：恶意源站用 chunked 大响应能直接把 Node 进程打爆 */
export async function readTextLimited(res: Response): Promise<string> {
  // 单测注入的 fetch 桩可能只实现 text()，没有流；回退分支同样要限长
  if (!res.body) {
    const text = await res.text();
    if (Buffer.byteLength(text) > MAX_TEXT_BYTES) {
      throw new Error("响应体超过 2MB，已中止");
    }
    return text;
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    bytes += value.byteLength;
    if (bytes > MAX_TEXT_BYTES) {
      await reader.cancel();
      throw new Error("响应体超过 2MB，已中止");
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}
