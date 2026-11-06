import fs from "node:fs";
import { NextRequest, NextResponse } from "next/server";
import { timingSafeEqual } from "node:crypto";
import { subscriberCount } from "@/lib/bus";
import { DATA_DIR, one } from "@/lib/db";
import { parseStamp } from "@/lib/format";
import { getRecentRuns, getSources, getStats } from "@/lib/queries";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const NO_STORE = { "Cache-Control": "no-store" } as const;

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a, "utf8");
  const y = Buffer.from(b, "utf8");
  if (x.length !== y.length) return false;
  return timingSafeEqual(x, y);
}

/** 明细（counts / memory / sseClients）只给持有 WORKER_TOKEN 或 ADMIN_SECRET 的调用方 */
function isTrusted(req: NextRequest): boolean {
  const expected = [process.env.WORKER_TOKEN, process.env.ADMIN_SECRET].filter((t): t is string =>
    Boolean(t && t.trim())
  );
  if (!expected.length) return false;

  const auth = req.headers.get("authorization") ?? "";
  const bearer = /^Bearer\s+(.+)$/i.exec(auth.trim())?.[1]?.trim();
  const provided = [req.headers.get("x-worker-token"), bearer].filter((t): t is string =>
    Boolean(t)
  );

  return provided.some((p) => expected.some((e) => safeEqual(p, e)));
}

export async function GET(req: NextRequest) {
  const started = Date.now();
  const base = { ok: true, status: "ok" as const, uptimeSec: Math.round(process.uptime()) };

  try {
    if (!isTrusted(req)) {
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

    const [stats, runs, sources] = await Promise.all([getStats(), getRecentRuns(5), getSources()]);
    const mem = process.memoryUsage();

    // 调度器是进程内 setInterval：web 进程一停，采集就静默停摆。
    // 这里把「超过 2 倍周期还没跑过的活跃源」暴露出来，外部拨测才能发现停机
    // （本次审计就实测到 590 分钟零产出而 /api/health 一直是 ok）。
    const now = Date.now();
    const stalledSources = sources
      .filter((s) => s.is_active)
      .filter((s) => {
        const last = parseStamp(s.last_run_at).getTime();
        const budget = Math.max(5, s.interval_min) * 60_000 * 2;
        return !Number.isFinite(last) || now - last > budget;
      })
      .map((s) => ({ id: s.id, name: s.name, lastRunAt: s.last_run_at }));

    return NextResponse.json(
      {
        ...base,
        dbLatencyMs: Date.now() - started,
        sseClients: subscriberCount(),
        counts: stats,
        lastRuns: runs,
        stalledSources,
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
