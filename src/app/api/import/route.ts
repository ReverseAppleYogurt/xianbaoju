import { NextRequest, NextResponse } from "next/server";
import { extractAnchorHrefs } from "@/lib/affiliate";
import { flushNow } from "@/lib/db";
import { externalSourceId, ingestItems } from "@/lib/ingest";
import { getChannelBySlug } from "@/lib/queries";
import { rateLimit } from "@/lib/ratelimit";
import { clientIp } from "@/lib/req";
import { isWorkerAuthorized, unauthorized } from "@/lib/worker-auth";
import { isSafeSlug, safeExternalHref } from "@/lib/safe-url";
import { findContentProblem, findNameProblem } from "@/lib/content-guard";
import { stripTags } from "@/lib/html";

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
  const platform = String(body.platform ?? "").slice(0, 20);
  // sourceName 是对外展示的来源名称：与后台来源名一致走名称闸门（保留字 + 内容规范），
  // 避免用 "线报局" 冒充官方来源；命中时直接拒绝整批导入，不进入 ingestItems 写库。
  if (findNameProblem(sourceName) || findContentProblem(platform)) {
    return NextResponse.json({ error: "内容不符合规范" }, { status: 400 });
  }

  // 围栏必须在 stripTags 之后：先过滤再去掉 HTML 标签，<a> 这类标签就能把命中词拆开绕过。
  const items = body.items
    .slice(0, 40)
    .filter((i) => i && typeof i.title === "string" && i.title.trim())
    .map((i) => {
      // 保留原有 stripTags(String(i.description)) 写法：content-guard 的静态检查锁定了这串字面量，
      // 围栏必须继续发生在去 HTML 标签之后（<a> 拆词绕过）。
      const description = i.description
        ? stripTags(String(i.description)).slice(0, 4000)
        : undefined;
      // stripTags 会把 <a href> 连同 URL 一起丢掉；把绝对 http(s) href 单独交给 ingest 转链，
      // 不拼回 description —— posts.content 的展示/FTS 语义保持原样。
      const affiliateUrls = i.description
        ? extractAnchorHrefs(String(i.description)).filter((href) => !description?.includes(href))
        : [];
      return {
        title: stripTags(String(i.title)).trim().slice(0, 200),
        url: i.url ? safeExternalHref(String(i.url))?.slice(0, 800) : undefined,
        description,
        affiliateUrls,
        category: i.category ? String(i.category).slice(0, 30) : undefined,
        platform: i.platform ? String(i.platform).slice(0, 20) : undefined,
        price: typeof i.price === "number" && Number.isFinite(i.price) ? i.price : null,
      };
    });

  // 导入项同样会对外发布：命中围栏的单条跳过并记录计数，不让一条脏数据拖垮整批采集。
  const acceptedItems = items.filter((item) => {
    const problem = findContentProblem(
      [item.title, item.description, item.category, item.platform, item.url, ...item.affiliateUrls]
        .filter(Boolean)
        .join("\n")
    );
    if (problem) console.warn("[import] 内容围栏拦截一条导入项");
    return !problem;
  });

  const result = await ingestItems({
    sourceId: externalSourceId(sourceName),
    sourceName,
    sourceUrl,
    channelId: channel.id,
    platform,
    items: acceptedItems,
  });

  await flushNow();

  return NextResponse.json({
    ok: true,
    received: body.items.length,
    accepted: acceptedItems.length,
    added: result.added,
    skipped: result.skipped,
    pushed: result.pushed,
    ids: result.ids,
  });
}
