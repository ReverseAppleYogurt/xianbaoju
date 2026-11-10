import { NextRequest, NextResponse } from "next/server";
import { flushNow } from "@/lib/db";
import { externalSourceId, ingestItems } from "@/lib/ingest";
import { getChannelBySlug } from "@/lib/queries";
import { rateLimit } from "@/lib/ratelimit";
import { clientIp } from "@/lib/req";
import { isWorkerAuthorized, unauthorized } from "@/lib/worker-auth";
import { isSafeSlug, safeExternalHref } from "@/lib/safe-url";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type ImportItem = {
  title?: string;
  url?: string;
  description?: string;
  category?: string;
  platform?: string;
  price?: number | null;
};

/**
 * 外部抓取程序 → 站点入库
 * POST /api/import
 * header: x-worker-token
 * body: { sourceName, channelSlug, sourceUrl?, platform?, items: [...] }
 */
export async function POST(req: NextRequest) {
  if (!isWorkerAuthorized(req)) {
    return NextResponse.json(unauthorized(), { status: 401 });
  }
  const contentType = req.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().startsWith("application/json")) {
    return NextResponse.json({ error: "unsupported media type" }, { status: 415 });
  }

  const ip = await clientIp();
  const limited = rateLimit(`import:${ip}`, 60, 60_000);
  if (!limited.ok) {
    return NextResponse.json(
      { error: "too many requests" },
      { status: 429, headers: { "Retry-After": String(limited.retryAfter) } }
    );
  }

  const body = (await req.json().catch(() => null)) as {
    sourceName?: string;
    channelSlug?: string;
    sourceUrl?: string;
    platform?: string;
    items?: ImportItem[];
  } | null;

  if (!body || !Array.isArray(body.items) || body.items.length === 0) {
    return NextResponse.json({ error: "items 不能为空" }, { status: 400 });
  }

  const sourceName = (body.sourceName || "外部导入").slice(0, 40);
  const channelSlug = isSafeSlug(body.channelSlug ?? "") ? body.channelSlug! : "xianbaoku";
  const channel = await getChannelBySlug(channelSlug);
  if (!channel) {
    // 不回显用户输入：错误信息会进反代日志 / 监控，避免成为反射面
    return NextResponse.json({ error: "频道不存在" }, { status: 400 });
  }

  // sourceUrl 的 host 会进入转链动态白名单，先过同一套结构闸门
  const sourceUrl = safeExternalHref(body.sourceUrl ?? "") ?? "";

  const items = body.items
    .slice(0, 40)
    .filter((i) => i && typeof i.title === "string" && i.title.trim())
    .map((i) => ({
      title: String(i.title).trim().slice(0, 200),
      url: i.url ? safeExternalHref(String(i.url))?.slice(0, 800) : undefined,
      description: i.description ? String(i.description).slice(0, 4000) : undefined,
      category: i.category ? String(i.category).slice(0, 30) : undefined,
      platform: i.platform ? String(i.platform).slice(0, 20) : undefined,
      price: typeof i.price === "number" && Number.isFinite(i.price) ? i.price : null,
    }));

  const result = await ingestItems({
    sourceId: externalSourceId(sourceName),
    sourceName,
    sourceUrl,
    channelId: channel.id,
    platform: String(body.platform ?? "").slice(0, 20),
    items,
  });

  await flushNow();

  return NextResponse.json({
    ok: true,
    received: body.items.length,
    accepted: items.length,
    added: result.added,
    skipped: result.skipped,
    pushed: result.pushed,
    ids: result.ids,
  });
}
