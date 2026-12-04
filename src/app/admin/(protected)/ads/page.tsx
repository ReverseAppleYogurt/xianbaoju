import { listAds } from "@/lib/queries";
import { shortStamp } from "@/lib/format";
import { addAdAction, toggleAdAction } from "../../actions";

export const dynamic = "force-dynamic";

export default async function AdminAds({
  searchParams,
}: {
  searchParams: Promise<{ error?: string }>;
}) {
  const [ads, sp] = await Promise.all([listAds(), searchParams]);

  return (
    <>
      {sp.error === "content" ? (
        <div className="notice warn">广告标题或描述不符合规范，请修改后再提交。</div>
      ) : null}
      <div className="section-title" style={{ marginTop: 0 }}>
        广告位
        <span className="dim" style={{ fontSize: 12, letterSpacing: 0 }}>
          原生插入信息流，标注「推广」，符合广告标识要求
        </span>
      </div>

      <div className="notice">
        当前只展示 1 条：按 position 升序取第一条启用中的广告。position 表示插入到第几条之后（默认
        8）。
      </div>

      <table className="table" style={{ marginBottom: 24 }}>
        <thead>
          <tr>
            <th style={{ width: 50 }}>ID</th>
            <th>标题</th>
            <th style={{ width: 260 }}>链接</th>
            <th style={{ width: 80 }}>位置</th>
            <th style={{ width: 130 }}>开始</th>
            <th style={{ width: 90 }}>状态</th>
            <th style={{ width: 110 }}>操作</th>
          </tr>
        </thead>
        <tbody>
          {ads.map((a) => (
            <tr key={a.id}>
              <td className="mono">{a.id}</td>
              <td>
                {a.title}
                <div className="dim" style={{ fontSize: 12 }}>
                  {a.description}
                </div>
              </td>
              <td
                className="mono dim"
                style={{ maxWidth: 260, overflow: "hidden", textOverflow: "ellipsis" }}
              >
                {a.url}
              </td>
              <td className="mono">{a.position}</td>
              <td className="dim">{shortStamp(a.start_at)}</td>
              <td>
                <span className={`tag ${a.is_active ? "tag-green" : "tag-orange"}`}>
                  {a.is_active ? "启用" : "停用"}
                </span>
              </td>
              <td className="actions">
                <form action={toggleAdAction.bind(null, a.id, !a.is_active)}>
                  <button className="mini-btn" type="submit">
                    {a.is_active ? "停用" : "启用"}
                  </button>
                </form>
              </td>
            </tr>
          ))}
          {ads.length === 0 && (
            <tr>
              <td colSpan={7} className="dim">
                还没有广告位。
              </td>
            </tr>
          )}
        </tbody>
      </table>

      <div className="section-title">新增广告位</div>
      <form className="panel" action={addAdAction} style={{ padding: 16 }}>
        <div className="form-row">
          <div className="field">
            <label htmlFor="title">标题</label>
            <input id="title" name="title" required placeholder="京东超级红包 · 每日三次" />
          </div>
          <div className="field">
            <label htmlFor="url">链接</label>
            <input id="url" name="url" required placeholder="https://www.jd.com" />
          </div>
          <div className="field">
            <label htmlFor="position">插入位置</label>
            <input id="position" name="position" type="number" min="1" max="20" defaultValue={8} />
          </div>
        </div>
        <div className="field">
          <label htmlFor="description">描述（可选）</label>
          <input
            id="description"
            name="description"
            placeholder="活动由京东联盟提供，以活动页为准"
          />
        </div>
        <button className="btn btn-primary" type="submit">
          新增
        </button>
      </form>
    </>
  );
}
