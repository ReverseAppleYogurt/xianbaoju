/**
 * 请求体上限判定抽成纯函数，让单测能直接断言运行时行为，
 * 而不是只在 proxy.ts 里 grep 源码字符串（proxy 运行在 Next runtime，不便直接实例化）。
 */
export const MAX_BODY_BYTES = 2 * 1024 * 1024;

export function isOversizedRequest(input: {
  method: string;
  pathname: string;
  contentLength: string | null;
  transferEncoding: string | null;
}): boolean {
  const method = input.method.toUpperCase();
  if (method !== "POST" && method !== "PUT" && method !== "PATCH") return false;
  if (Number(input.contentLength ?? 0) > MAX_BODY_BYTES) return true;

  // 直连 3000 时 nginx 的 client_max_body_size 不生效；chunked 没有 Content-Length，
  // 下游 req.json() 会把整个 body 读进内存。只卡 /api/：页面路由的 Server Action
  // 表单提交不该被这条闸门误伤。
  return (
    input.pathname.startsWith("/api/") &&
    (input.transferEncoding ?? "").toLowerCase().includes("chunked")
  );
}
