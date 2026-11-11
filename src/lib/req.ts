import { headers } from "next/headers";
import { clientIpFromHeaders } from "./client-ip.ts";

/**
 * 取客户端 IP（用于限流键）。
 *
 * 采信规则（哪些转发头可信、取哪一段、非法值怎么处理）全部在 `src/lib/client-ip.ts`，
 * 与 `src/proxy.ts` 的后台入口白名单共用同一份实现，避免两处实现漂移。
 */
export async function clientIp(): Promise<string> {
  return clientIpFromHeaders(await headers());
}
