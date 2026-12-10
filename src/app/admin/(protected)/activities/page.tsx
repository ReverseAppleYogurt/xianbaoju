import { listActivities } from "@/lib/queries";
import { shortStamp } from "@/lib/format";
import {
  addActivityAction,
  toggleActivityAction,
  toggleActivityOfficialAction,
} from "../../actions";

export const dynamic = "force-dynamic";

export default async function AdminActivities({
  searchParams,
}: {
  searchParams: Promise<{ error?: string }>;
}) {
  const [activities, sp] = await Promise.all([listActivities(), searchParams]);

  return (
    <>
      {sp.error === "duplicate" ? (
        <div className="notice warn">活动 key 已存在，请换一个再提交。</div>
      ) : null}
      {sp.error === "invalid" ? (
        <div className="notice warn">
          活动字段不合法：key 只能用小写字母/数字/连字符，时间格式需为 YYYY-MM-DD HH:MM:SS
          且开始早于结束，链接必须是 http(s)。
        </div>
      ) : null}
      <div className="section-title" style={{ marginTop: 0 }}>
        活动
        <span className="dim" style={{ fontSize: 12, letterSpacing: 0 }}>
          全部活动（含下架 / 已过期）· 官方开关只影响活动页「官方」筛选
        </span>
      </div>

      <div className="notice">
        活动页只展示「已上架且在起止时间内」的活动；过期行由每日 03:20 的 auto-prune-activities
        清理（retention=0 时到期即删，含已下架/历史行）。
      </div>

      <table className="table" style={{ marginBottom: 24 }}>
        <thead>
          <tr>
            <th style={{ width: 50 }}>ID</th>
            <th>标题</th>
            <th style={{ width: 90 }}>平台</th>
            <th style={{ width: 230 }}>时间</th>
            <th style={{ width: 80 }}>上架</th>
            <th style={{ width: 90 }}>官方</th>
            <th style={{ width: 230 }}>操作</th>
          </tr>
        </thead>
        <tbody>
          {activities.map((a) => (
            <tr key={a.id}>
              <td className="mono">{a.id}</td>
              <td>
                {a.title}
                <div className="dim mono" style={{ fontSize: 12 }}>
                  {a.key}
                </div>
              </td>
              <td className="dim">{a.platform}</td>
              <td className="dim">
                {shortStamp(a.start_at)}
                <br />
                {shortStamp(a.end_at)}
              </td>
              <td>
                <span className={`tag ${a.is_active ? "tag-green" : "tag-orange"}`}>
                  {a.is_active ? "上架" : "下架"}
                </span>
              </td>
              <td>
                <span className={`tag ${a.official ? "tag-blue" : ""}`}>
                  {a.official ? "官方" : "普通"}
                </span>
              </td>
              <td className="actions">
                <form action={toggleActivityAction.bind(null, a.id, !a.is_active)}>
                  <button className="mini-btn" type="submit">
                    {a.is_active ? "下架" : "上架"}
                  </button>
                </form>
                <form action={toggleActivityOfficialAction.bind(null, a.id, !a.official)}>
                  <button className="mini-btn" type="submit">
                    {a.official ? "取消官方" : "设为官方"}
                  </button>
                </form>
              </td>
            </tr>
          ))}
          {activities.length === 0 && (
            <tr>
              <td colSpan={7} className="dim">
                还没有活动。
              </td>
            </tr>
          )}
        </tbody>
      </table>

      <div className="section-title">新增活动</div>
      <form className="panel" action={addActivityAction} style={{ padding: 16 }}>
        <div className="form-row">
          <div className="field">
            <label htmlFor="key">key</label>
            <input id="key" name="key" required placeholder="jd-super-redpacket" />
          </div>
          <div className="field">
            <label htmlFor="title">标题</label>
            <input id="title" name="title" required placeholder="京东超级红包" />
          </div>
          <div className="field">
            <label htmlFor="platform">平台</label>
            <input id="platform" name="platform" placeholder="京东" />
          </div>
          <div className="field">
            <label htmlFor="color">颜色</label>
            <input id="color" name="color" defaultValue="#1677ff" />
          </div>
        </div>
        <div className="form-row">
          <div className="field">
            <label htmlFor="start_at">开始时间</label>
            <input id="start_at" name="start_at" required placeholder="YYYY-MM-DD HH:MM:SS" />
          </div>
          <div className="field">
            <label htmlFor="end_at">结束时间</label>
            <input id="end_at" name="end_at" required placeholder="YYYY-MM-DD HH:MM:SS" />
          </div>
          <div className="field">
            <label htmlFor="code">口令 / 短链（可选）</label>
            <input id="code" name="code" placeholder="￥ABC123￥" />
          </div>
        </div>
        <div className="field">
          <label htmlFor="url">活动链接</label>
          <input id="url" name="url" required placeholder="https://pro.jd.com/mall/active/xxx" />
        </div>
        <div className="field">
          <label htmlFor="content">正文（可选，多段用空行分隔）</label>
          <textarea id="content" name="content" rows={4} placeholder="玩法路径、加码时间等" />
        </div>
        <div className="field">
          <label htmlFor="official">
            <input id="official" name="official" type="checkbox" value="1" />{" "}
            官方活动（活动页可筛选）
          </label>
        </div>
        <button className="btn btn-primary" type="submit">
          新增
        </button>
      </form>
    </>
  );
}
