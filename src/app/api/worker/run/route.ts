import { NextRequest, NextResponse } from "next/server";
import { runActiveSources, runSource } from "@/lib/ingest";
import { backfillCjx8Comments, backfillIxbkDetails } from "@/lib/detail-backfill";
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
    /** 存量帖正文/上游评论补全：传非 0 即启用，数值为本轮最多处理条数（上限 50） */
    backfillDetail?: number;
    /** 定向补某一帖（用户报某条内容缺失时用），优先于 backfillDetail */
    backfillPostId?: number;
    /** 定向补一批帖（修复污染正文等已知范围数据），最多 50 条 */
    backfillPostIds?: number[];
    /** 允许用更短的干净正文覆盖（仅修复污染数据时使用） */
    backfillForce?: boolean;
    /** cjx8 存量帖评论补采：数值为本轮最多处理条数（上限 50） */
    backfillComments?: number;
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
  if (body.backfillComments) {
    const backfill = await backfillCjx8Comments({
      limit: Number(body.backfillComments) || 1,
      postIds: Array.isArray(body.backfillPostIds) ? body.backfillPostIds : undefined,
    });
    return NextResponse.json({ backfill });
  }
  if (body.backfillDetail || body.backfillPostId || body.backfillPostIds?.length) {
    const backfill = await backfillIxbkDetails({
      limit: Number(body.backfillDetail) || 1,
      postId: Number(body.backfillPostId) || 0,
      postIds: Array.isArray(body.backfillPostIds) ? body.backfillPostIds : undefined,
      force: body.backfillForce === true,
    });
    return NextResponse.json({ backfill });
  }
  // 主通道：排除官方 OpenAPI 源，避免与 1 分钟快通道重复抓同一批 URL
  const results = await runActiveSources({ excludeUrlIncludes: "/openapi/" });
  return NextResponse.json({ results });
}
