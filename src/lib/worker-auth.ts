import { timingSafeEqual } from "node:crypto";
import type { NextRequest } from "next/server";
import { insecureDevAllowed } from "./security-config";

/**
 * 运维 / 采集接口的令牌校验。
 *
 * 三条硬规则（上一版是「WORKER_TOKEN || ADMIN_SECRET || "zhxb-dev-secret"」，等于没锁）：
 * 1. 只认请求头：`x-worker-token` 或 `Authorization: Bearer`。
 *    绝不接受 `?token=` —— URL 会进访问日志、Referer、浏览器历史，泄露即长期有效。
 * 2. 没有显式配置令牌时**一律拒绝**，不退化成硬编码常量。
 * 3. 恒定时间比较，避免时序侧信道。
 */
export function workerToken(): string | null {
  // 只认 WORKER_TOKEN：它过去回退 ADMIN_SECRET，等于让采集令牌与后台会话 HMAC 同钥，
  // 任一处泄露即可按 auth.ts 离线伪造 zh_admin cookie。
  const token = process.env.WORKER_TOKEN?.trim();
  if (token) return token;

  // 只有显式放行的开发态才有固定本地值；生产或 NODE_ENV 误配一律 401，
  // 不能用「非 production」作为放行进后台接口的依据。
  if (insecureDevAllowed()) return "dev-local-only";
  return null;
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a, "utf8");
  const y = Buffer.from(b, "utf8");
  if (x.length !== y.length) return false;
  return timingSafeEqual(x, y);
}

/** 未配置令牌或令牌不匹配时返回 false，调用方负责回 401 */
export function isWorkerAuthorized(req: NextRequest): boolean {
  const expected = workerToken();
  if (!expected) return false;

  const bearer = /^Bearer\s+(.+)$/i.exec((req.headers.get("authorization") ?? "").trim())?.[1];
  const provided = req.headers.get("x-worker-token")?.trim() || bearer?.trim() || "";
  if (!provided) return false;

  return safeEqual(provided, expected);
}

/** 统一的 401 响应体，顺带说明该怎么配 */
export function unauthorized() {
  return {
    error: "unauthorized",
    hint: "需要 x-worker-token 或 Authorization: Bearer；请先设置 WORKER_TOKEN 环境变量",
  };
}
