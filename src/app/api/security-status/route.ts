import { NextRequest, NextResponse } from "next/server";
import { securityFlags } from "@/lib/security-config";
import { isWorkerAuthorized } from "@/lib/worker-auth";

export const dynamic = "force-dynamic";

/**
 * 只暴露布尔/计数，且仅允许持有 worker 令牌的拨测读取：
 * 匿名可读等于把「CSP 是否强制 / 密钥是否就绪 / 反代是否配置」直接送给攻击者。
 * 非生产环境仍直接 404，避免探针反推本机 NODE_ENV 误配。
 */
export async function GET(req: NextRequest) {
  if (process.env.NODE_ENV !== "production") {
    return new NextResponse(null, { status: 404 });
  }
  if (!isWorkerAuthorized(req)) {
    return NextResponse.json(
      { error: "unauthorized" },
      { status: 401, headers: { "Cache-Control": "no-store" } }
    );
  }
  return NextResponse.json(securityFlags(), {
    headers: { "Cache-Control": "no-store" },
  });
}
