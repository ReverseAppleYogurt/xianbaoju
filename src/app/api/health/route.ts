import fs from "node:fs";
import { NextRequest, NextResponse } from "next/server";
import { subscriberCount } from "@/lib/bus";
import { isWorkerAuthorized } from "@/lib/worker-auth";
import { DATA_DIR, one } from "@/lib/db";
import { parseStamp } from "@/lib/format";
import { getRecentRuns, getRecentRunsBySource, getSources, getStats } from "@/lib/queries";
import { computeFailingSources, intervalMinutesOf } from "@/lib/schedule-policy";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const NO_STORE = { "Cache-Control": "no-store" } as const;

export async function GET(req: NextRequest) {
  const started = Date.now();
  const base = { ok: true, status: "ok" as const, uptimeSec: Math.round(process.uptime()) };

  try {
    // 明细与其他运维接口共用同一把 WORKER_TOKEN，避免 health 自建一套「认 ADMIN_SECRET」的旁路
    if (!isWorkerAuthorized(req)) {
      // 未鉴权也要确认「库能读、数据目录能写」：
      // 否则容器里 bind mount 权限不对（落盘 EACCES）时健康检查永远是绿的，表现为「服务在但没数据」。
      try {
        await one("SELECT 1 AS ok");
        fs.accessSync(DATA_DIR, fs.constants.W_OK);
      } catch (probeErr) {
        // 探针错误信息里常有绝对路径（EACCES: …\data\zhxb.db），匿名调用方不应该看到
        console.error("[health] 未鉴权探针失败", probeErr);
        return NextResponse.json(
          {
            ok: false,
            status: "degraded" as const,
            uptimeSec: Math.round(process.uptime()),
          },
          { status: 503, headers: NO_STORE }
        );
      }
      return NextResponse.json(base, { headers: NO_STORE });
    }

    const [stats, runs, sources, runsBySource] = await Promise.all([
      getStats(),
      getRecentRuns(5),
      getSources(),
      getRecentRunsBySource(5),
    ]);
    const mem = process.memoryUsage();

    // 调度器是进程内 setInterval：web 进程一停，采集就静默停摆。
    // 这里把「超过 2 倍周期还没跑过的活跃源」暴露出来，外部拨测才能发现停机
    // （本次审计就实测到 590 分钟零产出而 /api/health 一直是 ok）。
    // 预算与调度口径统一走 intervalMinutesOf：openapi 源下限 1 分钟（2 倍 = 2 分钟），
    // 其它源下限 5 分钟，避免 interval_min 误填 0 时预算恒为 0 把正常源全报 stalled。
    const now = Date.now();
    const stalledSources = sources
      .filter((s) => s.is_active)
      .filter((s) => {
        const last = parseStamp(s.last_run_at).getTime();
        const budget = intervalMinutesOf(s) * 60_000 * 2;
        return !Number.isFinite(last) || now - last > budget;
      })
      .map((s) => ({ id: s.id, name: s.name, lastRunAt: s.last_run_at }));
    // 连续失败源：每个活跃源最近 5 条运行里连续 ≥3 条非空 error，供外部拨测提前发现坏源
    const failingSources = computeFailingSources(sources, runsBySource, 3);

    return NextResponse.json(
      {
        ...base,
        dbLatencyMs: Date.now() - started,
        sseClients: subscriberCount(),
        counts: stats,
        lastRuns: runs,
        stalledSources,
        failingSources,
        memory: {
          rssMb: Math.round((mem.rss / 1024 / 1024) * 10) / 10,
          heapUsedMb: Math.round((mem.heapUsed / 1024 / 1024) * 10) / 10,
        },
      },
      { headers: NO_STORE }
    );
  } catch (err) {
    console.error("[health] 查询失败", err);
    return NextResponse.json(
      {
        ok: false,
        status: "degraded" as const,
        uptimeSec: Math.round(process.uptime()),
      },
      { status: 500, headers: NO_STORE }
    );
  }
}
