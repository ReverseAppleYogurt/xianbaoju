import type { CSSProperties } from "react";

import {
  brokenLinkCount,
  getChannels,
  getRecentRuns,
  getSources,
  listBrokenLinks,
} from "@/lib/queries";
import { parseStamp, shortStamp } from "@/lib/format";
import { safeColor } from "@/lib/safe-url";
import type { Source, SourceRun } from "@/lib/types";
import {
  addSourceAction,
  checkLinksAction,
  runAllSourcesAction,
  runSourceAction,
  toggleSourceAction,
} from "../../actions";

export const dynamic = "force-dynamic";

const TYPE_LABEL: Record<string, string> = {
  demo: "演示",
  rss: "RSS",
  json: "JSON",
  html: "HTML",
  weibo: "微博",
};

/** 徽标配色（内联 style，不改 globals.css） */
const HEALTH_RED = "#ff4d4f";
const HEALTH_YELLOW = "#faad14";
const HEALTH_GREEN = "#52c41a";
const HEALTH_GRAY = "#8c8c8c";

const BADGE_BASE: CSSProperties = {
  display: "inline-block",
  color: "#fff",
  fontSize: 11,
  lineHeight: "15px",
  padding: "1px 6px",
  borderRadius: 3,
  whiteSpace: "nowrap",
};

/**
 * Server Component 每次请求都会重新执行函数体，用 helper 取当前时刻；
 * 直接在 render 里调 Date.now() 会被 react-hooks/purity 规则拦（见原模块级常量注释的历史）。
 */
function requestNow(): number {
  return Date.now();
}

/** 停摆阈值：max(interval_min, 5) × 3 分钟 */
function staleLimitMinutes(intervalMin: number): number {
  return Math.max(intervalMin, 5) * 3;
}

/** 从最新一轮往前数连续「入库 0 条」的轮次（runs 按 id 倒序传入） */
function zeroOutputStreak(recent: SourceRun[]): number {
  let streak = 0;
  for (const run of recent) {
    if (Number(run.added) !== 0) break;
    streak += 1;
  }
  return streak;
}

type HealthBadge = {
  label: string;
  background: string;
  title: string;
};

/**
 * 单源健康判定（三档 + 停用态）。
 *
 * 局限：页面只能拿到全站最近 N 次运行的明细（getRecentRuns），无法为每个源取到
 * 「最近 N 轮」的完整历史；因此「零产出」用可见范围内的连续轮次判断，够不到 N 轮时
 * 只代表「可见范围内连续零产出」，title 里会写明轮次数。
 */
function sourceHealth(source: Source, recent: SourceRun[], now: number): HealthBadge {
  const total = Number(source.total_runs);
  const ok = Number(source.ok_runs);
  const rate = total > 0 ? Math.round((ok / total) * 100) : 0;
  const rateNote = total > 0 ? `成功率 ${rate}%（${ok}/${total}）` : "还没有成功/失败统计";

  if (!source.is_active) {
    return {
      label: "停用",
      background: HEALTH_GRAY,
      title: `源已停用，不做健康判定；${rateNote}`,
    };
  }

  const limit = staleLimitMinutes(Number(source.interval_min));
  const last = source.last_run_at ? parseStamp(source.last_run_at) : null;
  const lastMs = last ? last.getTime() : NaN;
  const elapsedMin = Number.isFinite(lastMs) ? Math.floor((now - lastMs) / 60_000) : NaN;

  if (!Number.isFinite(elapsedMin)) {
    return {
      label: "停摆",
      background: HEALTH_RED,
      title: source.last_run_at
        ? `上次运行时间「${source.last_run_at}」解析失败，无法确认是否在跑；${rateNote}`
        : `从未运行过（间隔 ${source.interval_min}min，阈值 ${limit}min）；${rateNote}`,
    };
  }

  if (elapsedMin > limit) {
    return {
      label: "停摆",
      background: HEALTH_RED,
      title: `已 ${elapsedMin} 分钟没有运行，超过阈值 ${limit} 分钟（max(间隔 ${source.interval_min}min, 5) × 3）；${rateNote}`,
    };
  }

  // 用「最近 10 轮」而不是累计 ok/total 判异常：累计值会把历史故障永远算进去。
  // 实测最高效的「线报酷·最新线报」最近 30/30 全命中，累计成功率却低于 50%——
  // 按累计判定会让最健康的源一直挂红，反而掩盖真正停摆的源。
  const window = recent.slice(0, 10);
  if (window.length >= 3) {
    const failed = window.filter((run) => run.error).length;
    const recentRate = Math.round(((window.length - failed) / window.length) * 100);
    if (recentRate < 50) {
      return {
        label: "异常",
        background: HEALTH_RED,
        title: `最近 ${window.length} 轮成功率 ${recentRate}%（${window.length - failed}/${
          window.length
        }），累计 ${rate}%（${ok}/${total}）；上次运行在 ${elapsedMin} 分钟前`,
      };
    }
  }

  const latest = recent[0];
  if (latest && Number(latest.added) === 0) {
    const fetched = Number(latest.fetched);
    const skipped = Number(latest.skipped);
    const streak = zeroOutputStreak(recent);
    if (fetched > 0) {
      return {
        label: "零产出",
        background: HEALTH_YELLOW,
        title: `可见范围内最近 ${streak} 轮入库 0 条；本轮抓取 ${fetched} 条、跳过 ${skipped} 条，可能全是重复或被过滤`,
      };
    }
    if (!latest.error.trim()) {
      return {
        label: "零产出",
        background: HEALTH_YELLOW,
        title: `可见范围内最近 ${streak} 轮抓取 0 条且无报错，可能是选择器失效（源站改版）`,
      };
    }
  }

  return {
    label: "正常",
    background: HEALTH_GREEN,
    title: `${elapsedMin} 分钟前运行过（阈值 ${limit} 分钟）；${rateNote}`,
  };
}

export default async function AdminSources({
  searchParams,
}: {
  searchParams: Promise<{ error?: string }>;
}) {
  const [sources, runs, channels, brokenCount, brokenLinks, sp] = await Promise.all([
    getSources(),
    // 多取一些运行明细，够 31 个源每源至少覆盖一轮，健康判定才有数据可看；
    // 「最近运行」表只展示前 12 条（见下面的 shownRuns），表格长度不变。
    getRecentRuns(96),
    getChannels(),
    brokenLinkCount(),
    listBrokenLinks(8),
    searchParams,
  ]);

  // 每次请求取一次当前时刻，传给健康判定，避免模块级常量在服务长期运行时固化「距今多久」。
  const now = requestNow();

  /** 「最近运行」表固定展示的条数 */
  const shownRuns = runs.slice(0, 12);

  const totalAdded = shownRuns.reduce((sum, r) => sum + Number(r.added), 0);

  // runs 已按 id 倒序，首次出现即该源最近一轮
  const recentBySource = new Map<number, SourceRun[]>();
  for (const run of runs) {
    const list = recentBySource.get(run.source_id);
    if (list) list.push(run);
    else recentBySource.set(run.source_id, [run]);
  }

  return (
    <>
      {sp.error === "content" ? (
        <div className="notice warn">来源名称包含保留字或不符合规范的内容，请更换后再提交。</div>
      ) : null}
      <div className="section-title" style={{ marginTop: 0 }}>
        采集源
        <span className="dim" style={{ fontSize: 12, letterSpacing: 0 }}>
          {sources.length} 个源 · 最近 {shownRuns.length} 次运行共入库 {totalAdded} 条
        </span>
      </div>

      <div className="notice">
        管线：抓取 → 清洗 → AI 标题重写 → 风险过滤 → 相似度去重 → 入库 → SSE 广播 → 推送。 没配{" "}
        <code className="mono">AI_API_KEY</code> 时自动走规则版标题，管线依然可跑。
      </div>

      <div style={{ display: "flex", gap: 10, marginBottom: 16, flexWrap: "wrap" }}>
        <form action={runAllSourcesAction}>
          <button className="btn btn-brand" type="submit">
            ▶ 抓取全部启用源
          </button>
        </form>
        <a className="btn" href="/api/health" target="_blank" rel="noopener noreferrer">
          查看健康状态
        </a>
        <form action={checkLinksAction}>
          <button className="btn" type="submit">
            检测失效链接（{brokenCount}）
          </button>
        </form>
      </div>

      {brokenLinks.length > 0 && (
        <>
          <table className="table" style={{ marginBottom: 24 }}>
            <thead>
              <tr>
                <th>失效线报</th>
                <th style={{ width: 320 }}>目标链接</th>
                <th style={{ width: 130 }}>检测时间</th>
              </tr>
            </thead>
            <tbody>
              {brokenLinks.map((l) => (
                <tr key={l.id}>
                  <td>{l.title}</td>
                  <td
                    className="mono dim"
                    style={{ maxWidth: 320, overflow: "hidden", textOverflow: "ellipsis" }}
                  >
                    {l.target_url}
                  </td>
                  <td className="dim">{shortStamp(l.checked_at)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}

      <table className="table" style={{ marginBottom: 24 }}>
        <thead>
          <tr>
            <th style={{ width: 46 }}>ID</th>
            <th>名称</th>
            <th style={{ width: 70 }}>类型</th>
            <th style={{ width: 110 }}>频道</th>
            <th style={{ width: 80 }}>频率</th>
            <th style={{ width: 148 }}>上次运行</th>
            <th style={{ width: 80 }}>成功率</th>
            <th style={{ width: 132 }}>操作</th>
          </tr>
        </thead>
        <tbody>
          {sources.map((s) => {
            const rate = s.total_runs ? Math.round((s.ok_runs / s.total_runs) * 100) : 0;
            const health = sourceHealth(s, recentBySource.get(s.id) ?? [], now);
            return (
              <tr key={s.id}>
                <td className="mono">{s.id}</td>
                <td>
                  <span className="prefix" style={{ color: safeColor(s.channel_color ?? "") }}>
                    {s.channel_prefix}
                  </span>
                  {s.name}
                  {!s.is_active && (
                    <span className="tag" style={{ marginLeft: 6 }}>
                      停用
                    </span>
                  )}
                </td>
                <td>{Object.hasOwn(TYPE_LABEL, s.type) ? TYPE_LABEL[s.type] : s.type}</td>
                <td>{s.channel_name}</td>
                <td className="mono">{s.interval_min}min</td>
                <td className="dim">
                  <span
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 4,
                      whiteSpace: "nowrap",
                    }}
                  >
                    <span
                      style={{ ...BADGE_BASE, background: health.background }}
                      title={health.title}
                    >
                      {health.label}
                    </span>
                    <span>{s.last_run_at ? shortStamp(s.last_run_at) : "—"}</span>
                  </span>
                </td>
                <td className="mono">{s.total_runs ? `${rate}%` : "—"}</td>
                <td className="actions">
                  <form action={runSourceAction.bind(null, s.id)}>
                    <button className="mini-btn" type="submit">
                      抓取
                    </button>
                  </form>{" "}
                  <form action={toggleSourceAction.bind(null, s.id, !s.is_active)}>
                    <button className="mini-btn" type="submit">
                      {s.is_active ? "停用" : "启用"}
                    </button>
                  </form>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>

      <div className="section-title">新增采集源</div>
      <form className="panel" action={addSourceAction} style={{ padding: 16, marginBottom: 24 }}>
        <div className="form-row">
          <div className="field">
            <label htmlFor="name">名称</label>
            <input id="name" name="name" required placeholder="微博 · 某博主" />
          </div>
          <div className="field">
            <label htmlFor="type">类型</label>
            <select id="type" name="type" defaultValue="html">
              <option value="html">html（列表页 + 详情页）</option>
              <option value="rss">rss</option>
              <option value="json">json</option>
              <option value="weibo">weibo（搜索 / 热搜 / 博主定向）</option>
              <option value="demo">demo（内置演示）</option>
            </select>
          </div>
          <div className="field">
            <label htmlFor="channelId">频道</label>
            <select id="channelId" name="channelId" defaultValue={channels[0]?.id}>
              {channels.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </div>
        </div>
        <div className="form-row">
          <div className="field">
            <label htmlFor="url">地址（RSS / JSON / HTML 页面）</label>
            <input id="url" name="url" placeholder="https://example.com/feed" />
          </div>
          <div className="field">
            <label htmlFor="platform">默认平台</label>
            <input id="platform" name="platform" placeholder="京东" />
          </div>
          <div className="field">
            <label htmlFor="intervalMin">抓取间隔（分钟）</label>
            <input id="intervalMin" name="intervalMin" type="number" min="5" defaultValue={30} />
          </div>
        </div>
        <div className="field">
          <label htmlFor="config">
            config（JSON）：rss 留空即可；html 需 {"{item,title,link,desc}"}（可选 pages 翻页、
            maxPerAuthor 每作者限流、detail 进详情页）；json 需 {"{itemsPath,titlePath,urlPath}"}
            ；weibo 需 {'{"mode":"search|author","keyword"|"names"}'}
          </label>
          <textarea
            id="config"
            name="config"
            placeholder='{"item":"ul.list > li","title":"a","link":"a","pages":3,"maxPerAuthor":2}'
          />
        </div>
        <button className="btn btn-primary" type="submit">
          新增采集源
        </button>
      </form>

      <div className="section-title">最近运行</div>
      <table className="table">
        <thead>
          <tr>
            <th style={{ width: 150 }}>源</th>
            <th style={{ width: 130 }}>开始</th>
            <th style={{ width: 80 }}>抓取</th>
            <th style={{ width: 80 }}>入库</th>
            <th style={{ width: 80 }}>跳过</th>
            <th>错误</th>
          </tr>
        </thead>
        <tbody>
          {shownRuns.map((r) => (
            <tr key={r.id}>
              <td>{r.source_name}</td>
              <td className="dim">{shortStamp(r.started_at)}</td>
              <td className="mono">{r.fetched}</td>
              <td
                className="mono"
                style={{ color: Number(r.added) ? "var(--tag-green-color)" : undefined }}
              >
                {r.added}
              </td>
              <td className="mono">{r.skipped}</td>
              <td
                style={{ color: r.error ? "var(--tag-red-color)" : "var(--color-text-tertiary)" }}
              >
                {r.error || "—"}
              </td>
            </tr>
          ))}
          {shownRuns.length === 0 && (
            <tr>
              <td colSpan={6} className="dim">
                还没有运行记录，点上面的「抓取全部启用源」试试。
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </>
  );
}
