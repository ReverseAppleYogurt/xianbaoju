import { NextResponse } from "next/server";

/**
 * 站内 302 一律用相对 Location。
 *
 * 生产在 nginx 反代后面，`req.url` 可能是内部监听地址（实测 `https://0.0.0.0:3000/...`），
 * `new URL(path, req.url)` 会把这个内部地址写进 Location，用户点开就是连接失败。
 * 相对 Location 由浏览器按当前站点解析，反代、端口与域名都不用在这里猜。
 */
export function redirectTo(path: string): NextResponse {
  return new NextResponse(null, {
    status: 302,
    headers: { Location: path, "Cache-Control": "no-store" },
  });
}
