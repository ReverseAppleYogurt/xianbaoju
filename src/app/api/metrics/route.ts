import fs from "node:fs";
import { NextRequest, NextResponse } from "next/server";
import { subscriberCount } from "@/lib/bus";
import { all, DB_PATH } from "@/lib/db";
import { parseStamp, stampMinutesAgo } from "@/lib/format";
import { getRecentRuns, getSources, getStats } from "@/lib/queries";
import { isWorkerAuthorized, unauthorized } from "@/lib/worker-auth";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Prometheus 文本格式指标（`text/plain; version=0.0.4`）。
 *
 * 为什么需要它：目前只有 `/api/health` 的 JSON，外部监控（Prometheus / Uptime Kuma /
 * 云监控）要么不会解析，要么只能做「活/死」判断。这里把「采集是否停摆、库多大、
 * 落盘多频繁、SSE 挂了多少」变成可抓取的时间序列，停机不再靠人发现。
 *
 * 鉴权：与采集接口一致（`x-worker-token` 或 `Authorization: Bearer`）。
 * 指标里有库大小与源清单，不适合公开。
 */
export async function GET(req: NextRequest) {
  if (!isWorkerAuthorized(req)) {
    return NextResponse.json(unauthorized(), { status: 401 });
  }

  const [stats, sources, runs] = await Promise.all([
    getStats(),
    getSources(),
    // 只取最近 400 条即可覆盖每个源的最近若干轮
    getRecentRuns(400),
  ]);

  let dbBytes = 0;
  try {
    dbBytes = fs.statSync(DB_PATH).size;
  } catch {
    dbBytes = 0;
  }

  const now = Date.now();
  const active = sources.filter((s) => s.is_active);
  const stalled = active.filter((s) => {
    const last = parseStamp(s.last_run_at).getTime();
    return !Number.isFinite(last) || now - last > Math.max(5, s.interval_min) * 60_000 * 2;
  });
  /**
   * 近期成功率用「最近 10 轮」而不是累计 `ok_runs / total_runs`。
   * 累计值会把历史故障（源站早期不稳定、一次性风控）永远算进去，
   * 实测最高效的「线报酷·最新线报」最近 30/30 全命中，累计却低于 50%，会一直误报。
   */
  const recentBySource = new Map<number, { rounds: number; failed: number }>();
  for (const run of runs) {
    const acc = recentBySource.get(run.source_id) ?? { rounds: 0, failed: 0 };
    if (acc.rounds >= 10) continue;
    acc.rounds += 1;
    if (run.error) acc.failed += 1;
    recentBySource.set(run.source_id, acc);
  }

  const lowSuccess = active.filter((s) => {
    const acc = recentBySource.get(s.id);
    // 样本不足 3 轮不下结论，避免刚建的源被立刻标红
    if (!acc || acc.rounds < 3) return false;
    return acc.failed / acc.rounds >= 0.5;
  });

  const mem = process.memoryUsage();
  // 统计/安全事件量（近 24h 按 kind）：外部监控可直接对 sec 突增做告警规则
  let statKindRows: Array<{ kind: string; c: number }> = [];
  try {
    // created_at 是站点时区墙钟字符串，必须用 stampMinutesAgo 口径（不能用 UTC toISOString）
    statKindRows = await all<{ kind: string; c: number }>(
      `SELECT kind, COUNT(*) AS c FROM stat_events WHERE created_at >= ? GROUP BY kind`,
      [stampMinutesAgo(24 * 60)]
    );
  } catch {
    statKindRows = [];
  }
  const lines: string[] = [
    "# HELP zhxb_posts_total 已发布线报总数",
    "# TYPE zhxb_posts_total gauge",
    `zhxb_posts_total ${stats.posts}`,
    "# HELP zhxb_posts_today 站点时区当日入库数",
    "# TYPE zhxb_posts_today gauge",
    `zhxb_posts_today ${stats.today}`,
    "# HELP zhxb_posts_pending 待审草稿数",
    "# TYPE zhxb_posts_pending gauge",
    `zhxb_posts_pending ${stats.pending}`,
    "# HELP zhxb_comments_total 评论总数",
    "# TYPE zhxb_comments_total gauge",
    `zhxb_comments_total ${stats.comments}`,
    "# HELP zhxb_clicks_total 转链点击明细存量（link_clicks 行数；删除帖子或 30 天清理会使其下降，不代表累计点击）",
    "# TYPE zhxb_clicks_total gauge",
    `zhxb_clicks_total ${stats.clicks}`,
    "# HELP zhxb_clicks_clean_total 干净口径累计转链点击数（post_links.clicks_clean 求和）",
    "# TYPE zhxb_clicks_clean_total gauge",
    `zhxb_clicks_clean_total ${stats.clicksClean}`,
    "# HELP zhxb_sources_active 启用的采集源数量",
    "# TYPE zhxb_sources_active gauge",
    `zhxb_sources_active ${active.length}`,
    "# HELP zhxb_sources_stalled 超过 2 倍周期未运行的源（>0 说明采集停摆）",
    "# TYPE zhxb_sources_stalled gauge",
    `zhxb_sources_stalled ${stalled.length}`,
    "# HELP zhxb_sources_low_success 成功率低于 50% 的源",
    "# TYPE zhxb_sources_low_success gauge",
    `zhxb_sources_low_success ${lowSuccess.length}`,
    "# HELP zhxb_sse_clients 当前 SSE 连接数",
    "# TYPE zhxb_sse_clients gauge",
    `zhxb_sse_clients ${subscriberCount()}`,
    "# HELP zhxb_db_bytes 数据库文件字节数（better-sqlite3 + WAL 主库大小）",
    "# TYPE zhxb_db_bytes gauge",
    `zhxb_db_bytes ${dbBytes}`,
    "# HELP zhxb_uptime_seconds 进程运行秒数",
    "# TYPE zhxb_uptime_seconds gauge",
    `zhxb_uptime_seconds ${Math.round(process.uptime())}`,
    "# HELP zhxb_memory_rss_bytes 常驻内存",
    "# TYPE zhxb_memory_rss_bytes gauge",
    `zhxb_memory_rss_bytes ${mem.rss}`,
    "# HELP zhxb_memory_heap_used_bytes V8 堆使用量",
    "# TYPE zhxb_memory_heap_used_bytes gauge",
    `zhxb_memory_heap_used_bytes ${mem.heapUsed}`,
  ];

  // 统计与安全事件量：sec 突增可直接配告警规则（如 5 分钟 > 50 条）
  lines.push("# HELP zhxb_stat_events_24h 近 24h stat_events 事件数（按 kind）");
  lines.push("# TYPE zhxb_stat_events_24h gauge");
  for (const row of statKindRows) {
    const kind = row.kind.replace(/["\\\n]/g, " ");
    lines.push(`zhxb_stat_events_24h{kind="${kind}"} ${Number(row.c)}`);
  }

  // 逐源状态：label 带源 id 与名字，便于在 Grafana 里定位「哪个源停了多久」
  lines.push("# HELP zhxb_source_last_run_seconds 距上次运行的秒数（-1 表示从未运行）");
  lines.push("# TYPE zhxb_source_last_run_seconds gauge");
  for (const s of sources) {
    const last = parseStamp(s.last_run_at).getTime();
    const ago = Number.isFinite(last) ? Math.round((now - last) / 1000) : -1;
    const name = s.name.replace(/["\\\n]/g, " ");
    lines.push(`zhxb_source_last_run_seconds{id="${s.id}",name="${name}"} ${ago}`);
  }
  lines.push("# HELP zhxb_source_ok 源是否健康（1=正常 0=停摆或低成功率）");
  lines.push("# TYPE zhxb_source_ok gauge");
  for (const s of sources) {
    const isStalled = stalled.some((x) => x.id === s.id);
    const isLow = lowSuccess.some((x) => x.id === s.id);
    const name = s.name.replace(/["\\\n]/g, " ");
    lines.push(`zhxb_source_ok{id="${s.id}",name="${name}"} ${isStalled || isLow ? 0 : 1}`);
  }

  return new NextResponse(`${lines.join("\n")}\n`, {
    headers: {
      "Content-Type": "text/plain; version=0.0.4; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}
