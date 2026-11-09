import { NextRequest, NextResponse } from "next/server";
import { isStorableImage } from "@/lib/post-images";
import { assertPublicUrlDeep } from "@/lib/ssrf";
import { imgProxySecretConfigured, verifyImageSig } from "@/lib/img-proxy";
import { rateLimit } from "@/lib/ratelimit";
import { clientIp } from "@/lib/req";

export const dynamic = "force-dynamic";

const MAX_BYTES = 8 * 1024 * 1024;
const ALLOWED_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif", "image/avif"]);

function reject(status: number): NextResponse {
  return new NextResponse("forbidden", {
    status,
    headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
  });
}

/** 同源图片代理：只取签名过的公网 https 图片，拒绝内网、SVG/HTML、超大响应与重定向 */
export async function GET(req: NextRequest) {
  if (!imgProxySecretConfigured()) return reject(503);

  const raw = req.nextUrl.searchParams.get("u") ?? "";
  const sig = req.nextUrl.searchParams.get("s") ?? "";
  if (!raw || !verifyImageSig(raw, sig)) return reject(403);
  if (!isStorableImage(raw)) return reject(403);

  try {
    await assertPublicUrlDeep(raw);
  } catch {
    return reject(403);
  }

  const ip = await clientIp().catch(() => "local");
  if (!rateLimit(`img-proxy:${ip}`, 120, 60_000).ok) return reject(429);

  try {
    const upstream = await fetch(raw, {
      redirect: "manual",
      signal: AbortSignal.timeout(8000),
      headers: { accept: "image/*", "user-agent": "xianbaoju-img-proxy/1.0" },
    });
    if (!upstream.ok || upstream.status >= 300) return reject(502);

    const type = (upstream.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
    if (!ALLOWED_TYPES.has(type)) return reject(415);
    if (Number(upstream.headers.get("content-length") ?? 0) > MAX_BYTES) return reject(413);

    const reader = upstream.body?.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (reader) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_BYTES) {
        await reader.cancel().catch(() => {});
        return reject(413);
      }
      chunks.push(value);
    }
    const body = Buffer.concat(chunks.map((c) => Buffer.from(c)));
    if (body.byteLength > MAX_BYTES) return reject(413);

    return new Response(body, {
      headers: {
        "Content-Type": type,
        "Cache-Control": "public, max-age=86400",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'",
      },
    });
  } catch {
    return reject(502);
  }
}
