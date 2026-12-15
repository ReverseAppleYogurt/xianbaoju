import { NextRequest, NextResponse } from "next/server";
import { checkLinks } from "@/lib/linkcheck";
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
  const limited = rateLimit(`linkcheck:${ip}`, 6, 60_000);
  if (!limited.ok) {
    return NextResponse.json(
      { error: "too many requests" },
      { status: 429, headers: { "Retry-After": String(limited.retryAfter) } }
    );
  }

  const limit = Math.max(
    1,
    Math.min(Number(req.nextUrl.searchParams.get("limit") ?? 25) || 25, 60)
  );
  const result = await checkLinks(limit);
  return NextResponse.json({ ok: true, ...result });
}
