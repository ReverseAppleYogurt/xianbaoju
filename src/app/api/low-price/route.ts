import { NextResponse } from "next/server";
import { rankLowestPrices } from "@/lib/queries";
import { rateLimit } from "@/lib/ratelimit";
import { clientIp } from "@/lib/req";

export const dynamic = "force-dynamic";

export async function GET() {
  const ip = await clientIp();
  const limited = rateLimit(`low-price:${ip}`, 60, 60_000);
  if (!limited.ok) {
    return NextResponse.json(
      { error: "too many requests" },
      { status: 429, headers: { "Retry-After": String(limited.retryAfter) } }
    );
  }

  const items = await rankLowestPrices(20);
  return NextResponse.json({ window: "24h", items }, { headers: { "Cache-Control": "no-store" } });
}
