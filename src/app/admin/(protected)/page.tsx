import Link from "next/link";
import {
  CLICK_COUNTER_CLEAN_NOTE,
  CLICK_COUNTER_HISTORICAL_NOTE,
  getChannels,
  getStats,
  listAdminPosts,
} from "@/lib/queries";
import { statOverview } from "@/lib/stat";
import { schedulerState } from "@/lib/scheduler";
import { securityWarnings } from "@/lib/auth";
import { shortStamp } from "@/lib/format";
import { autoReviewConfig } from "@/lib/auto-review-runner";
import { plainText } from "@/lib/html";
import { safeColor } from "@/lib/safe-url";
import {
  approveAction,
  batchPostAction,
  createPostAction,
  pinAction,
  publishDemoAction,
  purgeDemoAction,
  rejectAction,
  removeAction,
  runAutoReviewAction,
} from "../actions";

export const dynamic = "force-dynamic";

export default async function AdminHome({
  searchParams,
}: {
  searchParams: Promise<{ error?: string }>;
}) {
  const sp = await searchParams;
  const scheduler = schedulerState();
  const warns = securityWarnings();
  const reviewCfg = autoReviewConfig();
  const [stats, channels, drafts, recent, stat] = await Promise.all([
    getStats(),
    getChannels(),
    listAdminPosts("draft", 30),
    listAdminPosts(undefined, 12),
    statOverview(),
  ]);

  return (
    <>
      {sp.error === "content" ? (
        <div className="notice warn">标题、正文或平台包含不符合规范的内容，请修改后再提交。</div>
      ) : null}
      <div className="admin-grid">
        <div className="stat">
          <b>{stats.posts}</b>
          <span>已发布线报</span>
        </div>
        <div className="stat">
          <b>{stats.today}</b>
          <span>今日新增</span>
        </div>
        <div className="stat">
          <b>{stats.pending}</b>
          <span>待审核</span>
        </div>
        <div className="stat">
          <b>{stats.clicksClean}</b>
          <span>累计转链点击</span>
          <span className="dim" style={{ fontSize: 11 }}>
            {CLICK_COUNTER_CLEAN_NOTE}
          </span>
          <span className="dim" style={{ fontSize: 11 }} title={CLICK_COUNTER_HISTORICAL_NOTE}>
            历史累计（含旧口径）：{stats.clicks}
          </span>
        </div>
        <div className="stat">
          <b>{stat.todayPv}</b>
          <span>今日 PV（页面浏览量）</span>
        </div>
        <div className="stat">
          <b>{stat.todayUv}</b>
          <span>今日 UV（独立访客数）</span>
        </div>
        <div className="stat">
          <b>{stat.todayUvClean}</b>
          <span>今日真人 UV（已排除爬虫/异常）</span>
          <span className="dim" style={{ display: "block", fontSize: 11, marginTop: 4 }}>
            统计降噪仅剔除混合异常访客/单日高频/空
            UA/同源爬虫池；低密度轮换代理仍可能残留，非安全边界
          </span>
        </div>
        <div className="stat">
          <b>{stat.todayUvConfirmed}</b>
          <span>今日 JS 确认 UV（执行证明）</span>
          <span className="dim" style={{ display: "block", fontSize: 11, marginTop: 4 }}>
            浏览器真实执行 JS 且令牌校验通过、无环境风险位
          </span>
        </div>
        <div className="stat">
          <b>{stat.todayUvHuman}</b>
          <span>今日交互真人 UV（确认+手势+非机房）</span>
          <span className="dim" style={{ display: "block", fontSize: 11, marginTop: 4 }}>
            JS 确认 + 手势/点击/停留事件 + 非 IDC 网段
          </span>
        </div>
        <div className="stat">
          <b>{stat.todayUvIdc}</b>
          <span>今日机房 IP UV（仅标记不封）</span>
        </div>
        <div className="stat">
          <b>{stat.online}</b>
          <span>近 5 分钟在线（仅后台可见）</span>
        </div>
      </div>

      <div className="notice">
        自研后台：审核、置顶、频道、活动全部在这里完成。点「生成演示线报」可验证前台 SSE
        实时推送（新线报会秒级出现在首页顶部）。
      </div>

      {warns.length > 0 && (
        <div className="notice warn">
          安全自检：{warns.join("；")}。上线前务必在环境变量里改掉。
        </div>
      )}

      <div
        className="notice"
        style={{ background: "var(--bg-tertiary)", color: "var(--color-text-secondary)" }}
      >
        调度器：每 60 秒检查一次，按每个源的间隔自动抓取（启动 {scheduler.startedAt}，已执行{" "}
        {scheduler.tickCount} 轮，上次 {scheduler.lastTickAt || "—"}
        {scheduler.running ? "，正在抓取" : ""}）。
        {!scheduler.tickCount && " 若长时间不跑，检查是否设置了 DISABLE_SCHEDULER=1。"}
      </div>

      <div style={{ display: "flex", gap: 10, marginBottom: 20, flexWrap: "wrap" }}>
        <form action={publishDemoAction}>
          <button className="btn btn-brand" type="submit">
            ⚡ 生成一条演示线报并实时推送
          </button>
        </form>
        <Link className="btn" href="/admin/channels">
          管理频道
        </Link>
        <Link className="btn" href="/admin/sources">
          采集与源调试
        </Link>
        <Link className="btn" href="/admin/comments">
          评论审核
        </Link>
        <Link className="btn" href="/" target="_blank" rel="noopener noreferrer">
          查看前台
        </Link>
        <form action={purgeDemoAction}>
          <button className="btn" type="submit">
            清理演示数据（上线前）
          </button>
        </form>
      </div>

      <div className="section-title">
        待审核（{drafts.length}）
        <span style={{ marginLeft: 12, fontWeight: 400 }}>
          <form action={runAutoReviewAction} style={{ display: "inline" }}>
            <button className="mini-btn" type="submit">
              全自审跑一轮（{reviewCfg.mode === "enforce" ? "执行" : "预演"}）
            </button>
          </form>{" "}
          <Link className="mini-btn" href="/admin/auto-review">
            查看日志/回收站
          </Link>
          {reviewCfg.mode === "enforce" && (
            <span className="dim" style={{ fontSize: 12, marginLeft: 8 }}>
              执行模式：将自动通过/软删，最多 {reviewCfg.limit} 条
            </span>
          )}
        </span>
      </div>
      {drafts.length === 0 ? (
        <div className="empty" style={{ padding: "24px 10px" }}>
          没有待审核的线报。采集入库的草稿会出现在这里。
        </div>
      ) : (
        <>
          <form
            id="batch-posts"
            action={batchPostAction}
            className="actions"
            style={{ marginBottom: 10 }}
          >
            <button className="mini-btn" name="op" value="approve" type="submit">
              批量通过
            </button>
            <button className="mini-btn danger" name="op" value="remove" type="submit">
              批量删除
            </button>
            <span className="dim" style={{ fontSize: 12 }}>
              勾选下方条目后操作；未勾选则不生效
            </span>
          </form>
          <table className="table">
            <thead>
              <tr>
                <th style={{ width: 34 }} />
                <th style={{ width: 60 }}>ID</th>
                <th>标题 / 正文</th>
                <th style={{ width: 90 }}>平台</th>
                <th style={{ width: 140 }}>时间</th>
                <th style={{ width: 160 }}>操作</th>
              </tr>
            </thead>
            <tbody>
              {drafts.map((p) => (
                <tr key={p.id}>
                  <td>
                    <input type="checkbox" name="ids" value={p.id} form="batch-posts" />
                  </td>
                  <td className="mono">{p.id}</td>
                  <td style={{ maxWidth: 520 }}>
                    <div>
                      <span className="prefix" style={{ color: safeColor(p.channel_color) }}>
                        {p.channel_prefix}
                      </span>
                      {p.title}
                    </div>
                    <details style={{ marginTop: 4 }}>
                      <summary className="dim" style={{ cursor: "pointer", fontSize: 12 }}>
                        正文：{plainText(p.content, 80) || "（空）"}
                      </summary>
                      <div
                        className="dim"
                        style={{ whiteSpace: "pre-wrap", fontSize: 12, padding: "6px 0" }}
                      >
                        {p.content || "（空）"}
                      </div>
                    </details>
                  </td>
                  <td>{p.platform || "—"}</td>
                  <td className="dim">{shortStamp(p.published_at)}</td>
                  <td className="actions">
                    <form action={approveAction.bind(null, p.id)}>
                      <button className="mini-btn" type="submit">
                        通过
                      </button>
                    </form>{" "}
                    <form action={removeAction.bind(null, p.id)}>
                      <button className="mini-btn danger" type="submit">
                        删除
                      </button>
                    </form>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}

      <div className="section-title">手动发布一条线报</div>
      <form action={createPostAction} className="panel" style={{ padding: 16, marginBottom: 26 }}>
        <div className="form-row">
          <div className="field">
            <label htmlFor="channelId">频道</label>
            <select id="channelId" name="channelId" required defaultValue={channels[0]?.id}>
              {channels.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor="platform">平台</label>
            <input id="platform" name="platform" placeholder="京东 / 淘宝 / 拼多多…" />
          </div>
          <div className="field">
            <label htmlFor="price">价格（可空）</label>
            <input id="price" name="price" type="number" step="0.01" min="0" />
          </div>
        </div>

        <div className="field">
          <label htmlFor="title">标题（≤120 字，含价格与机制）</label>
          <input id="title" name="title" maxLength={120} required />
        </div>

        <div className="field">
          <label htmlFor="content">正文（纯文本，自动分段与识别链接）</label>
          <textarea id="content" name="content" placeholder={"领取方式：…\n注意事项：…"} />
        </div>

        <div className="form-row">
          <div className="field">
            <label htmlFor="linkUrl">直达链接（白名单域名）</label>
            <input id="linkUrl" name="linkUrl" placeholder="https://www.jd.com" />
          </div>
          <div className="field">
            <label htmlFor="status">状态</label>
            <select id="status" name="status" defaultValue="published">
              <option value="published">直接发布</option>
              <option value="draft">存入待审核</option>
            </select>
          </div>
          <div className="field" style={{ display: "flex", alignItems: "flex-end" }}>
            <button className="btn btn-primary" type="submit" style={{ width: "100%" }}>
              提交
            </button>
          </div>
        </div>
      </form>

      <div className="section-title">最近线报</div>
      <table className="table">
        <thead>
          <tr>
            <th style={{ width: 60 }}>ID</th>
            <th>标题</th>
            <th style={{ width: 90 }}>状态</th>
            <th style={{ width: 70 }}>热度</th>
            <th style={{ width: 200 }}>操作</th>
          </tr>
        </thead>
        <tbody>
          {recent.map((p) => (
            <tr key={p.id}>
              <td className="mono">{p.id}</td>
              <td>
                <span className="prefix" style={{ color: safeColor(p.channel_color) }}>
                  {p.channel_prefix}
                </span>
                <Link href={`/p/${p.id}`} target="_blank" rel="noopener noreferrer">
                  {p.title}
                </Link>
              </td>
              <td>
                <span className={`tag ${p.status === "published" ? "tag-green" : "tag-orange"}`}>
                  {p.status === "published" ? "已发布" : "草稿"}
                </span>
              </td>
              <td className="mono">{p.hot}</td>
              <td className="actions">
                <form action={pinAction.bind(null, p.id, !p.is_pinned)}>
                  <button className="mini-btn" type="submit">
                    {p.is_pinned ? "取消置顶" : "置顶"}
                  </button>
                </form>{" "}
                <form action={rejectAction.bind(null, p.id)}>
                  <button className="mini-btn" type="submit">
                    下架
                  </button>
                </form>{" "}
                <form action={removeAction.bind(null, p.id)}>
                  <button className="mini-btn danger" type="submit">
                    删除
                  </button>
                </form>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}
