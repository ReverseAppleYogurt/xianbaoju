import { NextResponse } from "next/server";
import { securityFlags } from "@/lib/security-config";

export const dynamic = "force-dynamic";

/**
 * 只暴露布尔/计数，便于外部拨测发现「服务在跑但安全配置缺失」；不含任何密钥或细节。
 * 非生产环境直接 404：避免匿名探针反推出「本机未设 NODE_ENV=production、默认口令可用」。
 */
export async function GET() {
  if (process.env.NODE_ENV !== "production") {
    return new NextResponse(null, { status: 404 });
  }
  return NextResponse.json(securityFlags(), {
    headers: { "Cache-Control": "no-store" },
  });
}
