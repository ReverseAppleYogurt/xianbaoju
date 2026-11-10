import { NextRequest, NextResponse } from "next/server";
import { isStorableImage } from "@/lib/post-images";
import { assertPublicUrlDeep } from "@/lib/ssrf";
import { upstreamImageReferer, verifyImageSig } from "@/lib/img-proxy";
import { rateLimit } from "@/lib/ratelimit";
import { clientIp } from "@/lib/req";

export const dynamic = "force-dynamic";

const MAX_BYTES = 8 * 1024 * 1024;
const MAX_REDIRECTS = 2;
const ALLOWED_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
  "image/gif",
  "image/avif",
]);

/** 上游 content-type 可伪造：靠魔数确认确实是图片，避免错误页被当图缓存 */
function hasImageMagic(buf: Buffer, type: string): boolean {
  const head = buf.subarray(0, 16);
  const hex = (start: number, end: number) => head.subarray(start, end).toString("hex");
  const ascii = (start: number, end: number) => head.subarray(start, end).toString("ascii");
  if (type === "image/png") return hex(0, 8) === "89504e470d0a1a0a";
  if (type === "image/jpeg" || type === "image/jpg") return hex(0, 3) === "ffd8ff";
  if (type === "image/gif") return ascii(0, 6) === "GIF87a" || ascii(0, 6) === "GIF89a";
  if (type === "image/webp") return ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP";
  if (type === "image/avif") return ascii(4, 12).includes("ftyp");
  return false;
}

function reject(status: number): NextResponse {
  return new NextResponse("forbidden", {
    status,
    headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
  });
}

/** 未消费的 upstream body 会占住 undici 连接，提前丢弃 */
async function drop(res: Response | null): Promise<void> {
  await res?.body?.cancel().catch(() => {});
}

/** 同源图片代理：只取签名过的公网 https 图片，逐跳校验，拒绝内网/SVG/HTML/超大响应 */
export async function GET(req: NextRequest) {
  const raw = req.nextUrl.searchParams.get("u") ?? "";
  const sig = req.nextUrl.searchParams.get("s") ?? "";
  if (!raw || !verifyImageSig(raw, sig)) return reject(403);
  if (!isStorableImage(raw)) return reject(403);

  // 两级限流：未配 TRUST_PROXY 时 clientIp() 恒为 "local"，只走放大的全局桶，
  // 避免所有访客共用 120/min 单桶导致少量详情页 PV 后全站 429 破图。
  if (!rateLimit("img-proxy:global", 1200, 60_000).ok) return reject(429);
  const ip = await clientIp().catch(() => "local");
  if (ip !== "local" && !rateLimit(`img-proxy:${ip}`, 120, 60_000).ok) return reject(429);

  try {
    let target = raw;
    let upstream: Response | null = null;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      // ALLOW_PRIVATE_SOURCES 只服务采集本地测试源，图片代理必须始终拒绝内网
      await assertPublicUrlDeep(target, false);
      if (hop > 0 && !isStorableImage(target)) return reject(403);

      // 防盗链图床（豆瓣/微博）必须带被认可的 Referer，否则只会拿到占位图或 403
      const headers: Record<string, string> = {
        accept: "image/avif,image/webp,image/*,*/*;q=0.8",
        "user-agent": "xianbaoju-img-proxy/1.0",
      };
      const referer = upstreamImageReferer(new URL(target).hostname);
      if (referer) headers.referer = referer;

      upstream = await fetch(target, {
        redirect: "manual",
        signal: AbortSignal.timeout(15_000),
        headers,
      });
      if (upstream.status >= 300 && upstream.status < 400) {
        const location = upstream.headers.get("location");
        if (!location || hop === MAX_REDIRECTS) {
          await drop(upstream);
          return reject(502);
        }
        target = new URL(location, target).href;
        await drop(upstream);
        continue;
      }
      break;
    }
    if (!upstream || !upstream.ok || upstream.status >= 300) {
      await drop(upstream);
      return reject(502);
    }

    const type = (upstream.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
    if (!ALLOWED_TYPES.has(type)) {
      await drop(upstream);
      return reject(415);
    }
    if (Number(upstream.headers.get("content-length") ?? 0) > MAX_BYTES) {
      await drop(upstream);
      return reject(413);
    }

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
    // 防盗链图床常用几十字节的占位图回 200；这种图缓存下来就是永久破图
    if (body.byteLength < 256) return reject(502);
    if (!hasImageMagic(body, type)) return reject(415);

    return new Response(body, {
      headers: {
        "Content-Type": type,
        // 挡住错误页靠上面的魔数校验；这里缩短强缓存，让上游换图后最多 10 分钟生效
        "Cache-Control": "public, max-age=600, stale-while-revalidate=86400",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'",
      },
    });
  } catch {
    return reject(502);
  }
}
