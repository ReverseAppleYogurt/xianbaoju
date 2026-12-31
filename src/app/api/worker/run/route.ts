import { NextRequest, NextResponse } from "next/server";
import { runActiveSources, runSource } from "@/lib/ingest";
import { backfillCjx8Comments, backfillIxbkDetails } from "@/lib/detail-backfill";
import { publishDemoPost } from "@/lib/demo";
import { rateLimit } from "@/lib/ratelimit";
import { clientIp } from "@/lib/req";
import { isWorkerAuthorized, unauthorized } from "@/lib/worker-auth";
import { runAutoReviewOnce } from "@/lib/auto-review-runner";
import { runOfficialRank, runOfficialRankIfDue } from "@/lib/official-rank-publish";
import { runHuodongSyncIfDue } from "@/lib/huodong-sync";
import { runAutoDedupe, runAutoDedupeIfDue } from "@/lib/auto-dedupe";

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
    /** 全自审：显式传 true 才跑一轮（受 AUTO_REVIEW_ENABLED / MODE 闸门约束） */
    autoReview?: boolean;
    /** 官方联盟榜单（京东/淘宝/拼多多）：传 true 立即跑一轮；对象可指定 dryRun/platforms */
    officialRank?: boolean | { dryRun?: boolean; platforms?: string[] };
    /** 自动存量去重：传 true 立即跑一轮（dryRun/limit 可调）；主通道按间隔自动轮询 */
    autoDedupe?: boolean | { dryRun?: boolean; limit?: number };
  };
  if (body.autoDedupe) {
    const opts = typeof body.autoDedupe === "object" ? body.autoDedupe : {};
    const result = await runAutoDedupe({ dryRun: opts.dryRun === true, limit: opts.limit });
    return NextResponse.json({ autoDedupe: result });
  }
  if (body.officialRank) {
    const opts = typeof body.officialRank === "object" ? body.officialRank : {};
    const result = await runOfficialRank({
      dryRun: opts.dryRun === true,
      platforms: Array.isArray(opts.platforms) ? opts.platforms : undefined,
    });
    return NextResponse.json({ officialRank: result });
  }
  if (body.autoReview) {
    // 显式触发一轮全自审；runner 内部仍受 AUTO_REVIEW_ENABLED/MODE 闸门约束（默认关闭不动作）
    const result = await runAutoReviewOnce(true);
    return NextResponse.json({ autoReview: result });
  }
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
  // 主通道：排除官方 OpenAPI 源，避免与 1 分钟快通道重复抓同一批 URL；
  // dueOnly：只跑已到间隔的源并按超期倍率排序（与 scheduler 同一口径），
  // 外部 cron 每分钟触发时不会把所有源每轮都重抓一遍。
  const results = await runActiveSources({ excludeUrlIncludes: "/openapi/", dueOnly: true });
  // 生产 scheduler 被 DISABLE_SCHEDULER=1 关闭，自动审核挂在主采集轮末尾兜底：
  // runAutoReviewOnce 内部受 AUTO_REVIEW_ENABLED 闸门控制，默认关闭时立即返回、零副作用。
  let autoReview: Awaited<ReturnType<typeof runAutoReviewOnce>> | undefined;
  try {
    autoReview = await runAutoReviewOnce();
  } catch {
    /* 自审失败不影响采集结果 */
  }
  // 官方热榜：按 OFFICIAL_RANK_INTERVAL_MIN（默认 60 分钟）节流，未配置凭据的平台自动跳过
  let officialRank: Awaited<ReturnType<typeof runOfficialRankIfDue>> = null;
  try {
    officialRank = await runOfficialRankIfDue();
  } catch {
    /* 官方榜单失败不影响采集结果 */
  }
  // 大促活动同步（年货节/618/双十一等）：按 HUODONG_SYNC_INTERVAL_MIN（默认 360 分钟）节流，
  // 未启用（HUODONG_SYNC_ENABLED≠1）或未到间隔立即返回 null，不影响采集与上面两轮任务。
  // worker 是唯一自动通道，必须 apply=true 真正落库：dry-run 不写 huodong_sync:last_run，
  // 持久标记节流在重启后将永远不生效（2026-12-31 与 huodong 会话确认的上线缺口）。
  let huodongSync: Awaited<ReturnType<typeof runHuodongSyncIfDue>> = null;
  try {
    huodongSync = await runHuodongSyncIfDue({ apply: true });
  } catch {
    /* 大促活动同步失败不影响采集结果 */
  }
  // 自动存量去重：按 AUTO_DEDUPE_INTERVAL_MIN（默认 360 分钟）节流；
  // 未启用（AUTO_DEDUPE_ENABLED≠1）或未到间隔立即返回 null，默认零副作用
  let autoDedupe: Awaited<ReturnType<typeof runAutoDedupeIfDue>> = null;
  try {
    autoDedupe = await runAutoDedupeIfDue();
  } catch {
    /* 自动去重失败不影响采集结果 */
  }
  return NextResponse.json({ results, autoReview, officialRank, huodongSync, autoDedupe });
}
