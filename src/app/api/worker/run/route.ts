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

  const body = (await req.json().catch(() => ({}))) as { sourceId?: number; demo?: boolean };
  if (body.demo) {
    const result = await publishDemoPost();
    return NextResponse.json({ demo: result });
  }
  if (body.sourceId) {
    const result = await runSource(Number(body.sourceId));
    return NextResponse.json({ results: [result] });
  }
  const results = await runActiveSources();
  return NextResponse.json({ results });
}
