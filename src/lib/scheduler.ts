import { runSource } from "./ingest";
import { getSources, recordSourceRun } from "./queries";
import { stamp, parseStamp } from "./format";
import { runAutoReviewOnce } from "./auto-review-runner";

export type SchedulerState = {
  startedAt: string;
  lastTickAt: string;
  running: boolean;
  tickCount: number;
  lastResults: { sourceId: number; name: string; added: number; skipped: number; error: string }[];
};

const g = globalThis as unknown as {
  __zhxbScheduler?: { timer: ReturnType<typeof setInterval>; state: SchedulerState };
};

function emptyState(): SchedulerState {
  return {
    startedAt: stamp(),
    lastTickAt: "",
    running: false,
    tickCount: 0,
    lastResults: [],
  };
}

export function schedulerState(): SchedulerState {
  return g.__zhxbScheduler?.state ?? emptyState();
}

/** openapi 源按分钟调度；其它源保持 5 分钟下限，避免后台误填 0 造成抓取风暴 */
function intervalOf(s: { type: string; interval_min: number }): number {
  return Math.max(s.type === "openapi" ? 1 : 5, Number(s.interval_min) || 1);
}

async function dueSources() {
  const sources = (await getSources()).filter((s) => s.is_active);
  const now = Date.now();
  return sources.filter((s) => {
    if (!s.last_run_at) return true;
    const last = parseStamp(s.last_run_at).getTime();
    if (Number.isNaN(last)) return true;
    return now - last >= intervalOf(s) * 60_000;
  });
}

async function tick() {
  const slot = g.__zhxbScheduler;
  if (!slot || slot.state.running) return;
  slot.state.running = true;
  slot.state.tickCount += 1;
  slot.state.lastTickAt = stamp();
  const results: SchedulerState["lastResults"] = [];

  try {
    // 到期源按「超期倍率」排序：每分钟源与长周期源公平竞争，避免新源因 id 大而长期饿死
    const now = Date.now();
    const due = (await dueSources())
      .map((s) => {
        const last = s.last_run_at ? parseStamp(s.last_run_at).getTime() : 0;
        const overdue = last ? (now - last) / (intervalOf(s) * 60_000) : Number.POSITIVE_INFINITY;
        return { s, overdue };
      })
      .sort((a, b) => b.overdue - a.overdue)
      .slice(0, 6)
      .map((x) => x.s);
    for (const source of due) {
      try {
        const r = await runSource(source.id);
        results.push({
          sourceId: source.id,
          name: source.name,
          added: r.added,
          skipped: r.skipped,
          error: r.error,
        });
      } catch (err) {
        const message = (err as Error).message;
        results.push({
          sourceId: source.id,
          name: source.name,
          added: 0,
          skipped: 0,
          error: message,
        });
        await recordSourceRun({
          sourceId: source.id,
          startedAt: stamp(),
          finishedAt: stamp(),
          fetched: 0,
          added: 0,
          skipped: 0,
          error: message,
          ok: false,
        });
      }
    }

    // 全自审：默认关闭（AUTO_REVIEW_ENABLED≠1 时函数立即返回，零副作用）；
    // 与采集共用一轮 tick，失败不影响采集结果。
    // 必须在 finally 之前 await：否则 running 锁会在自审完成前释放，
    // 60s 定时器可在自审窗口内重入、重复调用 AI 并写重复审计日志。
    try {
      await runAutoReviewOnce();
    } catch (err) {
      console.error("[auto-review]", err);
    }
  } finally {
    slot.state.lastResults = results;
    slot.state.running = false;
  }
}

/**
 * 进程内调度器：每 60 秒检查一次，按每个源的 interval_min 决定是否抓取。
 * 不依赖外部 cron；单实例部署下工作正常（sql.js 也必须单实例）。
 */
export function startScheduler() {
  if (process.env.DISABLE_SCHEDULER === "1") return;
  if (g.__zhxbScheduler) return;

  const state = emptyState();
  g.__zhxbScheduler = {
    state,
    timer: setInterval(() => {
      void tick().catch((err) => console.error("[scheduler]", err));
    }, 60_000),
  };

  // 启动 20 秒后跑第一次，避开冷启动
  setTimeout(() => {
    void tick().catch((err) => console.error("[scheduler]", err));
  }, 20_000).unref?.();

  console.log("[scheduler] 已启动（60s 检查周期）");
}

export function stopScheduler() {
  if (!g.__zhxbScheduler) return;
  clearInterval(g.__zhxbScheduler.timer);
  g.__zhxbScheduler = undefined;
}
