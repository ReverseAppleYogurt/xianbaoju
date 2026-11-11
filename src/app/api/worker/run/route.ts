import { NextRequest, NextResponse } from "next/server";
import { runActiveSources, runSource } from "@/lib/ingest";
import { publishDemoPost } from "@/lib/demo";
import { rateLimit } from "@/lib/ratelimit";
import { clientIp } from "@/lib/req";
import { isWorkerAuthorized, unauthorized } from "@/lib/worker-auth";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 300;

export async function POST(req: NextRequest) {
  if (!isWorkerAuthorized(req)) {
    return NextResponse.json(unauthorized(), { status: 401 });
  }

  const ip = await clientIp();
  const limited = rateLimit(`worker:${ip}`, 30, 60_000);
  if (!limited.ok) {
    return NextResponse.json(
      { error: "too many requests" },
      { status: 429, headers: { "Retry-After": String(limited.retryAfter) } }
    );
  }

  const body = (await req.json().catch(() => ({}))) as {
    sourceId?: number;
    demo?: boolean;
    /** 1 分钟快通道：只跑 cjx8 系源，让分钟级更新的内容尽快入库 */
    onlyCjx8?: boolean;
  };
  if (body.demo) {
    const result = await publishDemoPost();
    return NextResponse.json({ demo: result });
  }
  if (body.sourceId) {
    const result = await runSource(Number(body.sourceId));
    return NextResponse.json({ results: [result] });
  }
  if (body.onlyCjx8) {
    const results = await runActiveSources({ urlIncludes: "cjx8.com" });
    return NextResponse.json({ results });
  }
  // 主通道：排除 cjx8 系，避免与 1 分钟快通道重复抓同一批 URL
  const results = await runActiveSources({ excludeUrlIncludes: "cjx8.com" });
  return NextResponse.json({ results });
}
