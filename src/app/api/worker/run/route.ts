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
    /** 1 分钟快通道：只跑 cjx8 官方 OpenAPI 源（唯一允许的对 cjx8 请求方式） */
    onlyOpenapi?: boolean;
  };
  if (body.demo) {
    const result = await publishDemoPost();
    return NextResponse.json({ demo: result });
  }
  if (body.sourceId) {
    const result = await runSource(Number(body.sourceId));
    return NextResponse.json({ results: [result] });
  }
  if (body.onlyOpenapi) {
    const results = await runActiveSources({ urlIncludes: "/openapi/" });
    return NextResponse.json({ results });
  }
  // 主通道：排除官方 OpenAPI 源，避免与 1 分钟快通道重复抓同一批 URL
  const results = await runActiveSources({ excludeUrlIncludes: "/openapi/" });
  return NextResponse.json({ results });
}
