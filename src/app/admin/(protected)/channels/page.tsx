import Link from "next/link";
import { getChannels } from "@/lib/queries";
import { safeColor } from "@/lib/safe-url";
import { createChannelAction, toggleChannelAction } from "../../actions";

export const dynamic = "force-dynamic";

const GROUPS = ["精选频道", "豆瓣小组", "微博线报", "其他线报"];

export default async function AdminChannels({
  searchParams,
}: {
  searchParams: Promise<{ error?: string }>;
}) {
  const [channels, sp] = await Promise.all([getChannels(), searchParams]);

  return (
    <>
      {sp.error === "content" ? (
        <div className="notice warn">名称包含保留字或不符合规范的内容，请更换后再提交。</div>
      ) : null}
      <div className="section-title" style={{ marginTop: 0 }}>
        频道管理
        <span className="dim" style={{ fontSize: 12, letterSpacing: 0 }}>
          前缀字与配色决定列表里的色块，尽量保持同屏不撞色
        </span>
      </div>

      <table className="table" style={{ marginBottom: 26 }}>
        <thead>
          <tr>
            <th style={{ width: 60 }}>ID</th>
            <th style={{ width: 70 }}>色块</th>
            <th style={{ width: 150 }}>名称</th>
            <th style={{ width: 120 }}>slug</th>
            <th style={{ width: 110 }}>分组</th>
            <th style={{ width: 90 }}>线报数</th>
            <th style={{ width: 140 }}>操作</th>
          </tr>
        </thead>
        <tbody>
          {channels.map((c) => (
            <tr key={c.id}>
              <td className="mono">{c.id}</td>
              <td>
                <span className="prefix" style={{ color: safeColor(c.color), marginRight: 0 }}>
                  {c.prefix}
                </span>
              </td>
              <td>
                <Link href={`/c/${c.slug}`} target="_blank" rel="noopener noreferrer">
                  {c.name}
                </Link>
              </td>
              <td className="mono dim">{c.slug}</td>
              <td>{c.grp}</td>
              <td className="mono">{c.post_count}</td>
              <td className="actions">
                <form action={toggleChannelAction.bind(null, c.id, c.is_active ? false : true)}>
                  <button className="mini-btn" type="submit">
                    {c.is_active ? "停用" : "启用"}
                  </button>
                </form>
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      <div className="section-title">新增频道</div>
      <form className="panel" action={createChannelAction} style={{ padding: 16 }}>
        <div className="form-row">
          <div className="field">
            <label htmlFor="name">频道名</label>
            <input id="name" name="name" required placeholder="例如：什么值得买" />
          </div>
          <div className="field">
            <label htmlFor="slug">slug（英文/拼音）</label>
            <input id="slug" name="slug" required placeholder="smzdm" />
          </div>
          <div className="field">
            <label htmlFor="prefix">前缀字（1 个汉字）</label>
            <input id="prefix" name="prefix" required maxLength={1} placeholder="值" />
          </div>
        </div>
        <div className="form-row">
          <div className="field">
            <label htmlFor="grp">分组</label>
            <select id="grp" name="grp" defaultValue={GROUPS[0]}>
              {GROUPS.map((g) => (
                <option key={g} value={g}>
                  {g}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor="color">色块颜色</label>
            <input
              id="color"
              name="color"
              type="color"
              defaultValue="#1677ff"
              style={{ padding: 2, height: 36 }}
            />
          </div>
          <div className="field" style={{ display: "flex", alignItems: "flex-end" }}>
            <button className="btn btn-primary" type="submit" style={{ width: "100%" }}>
              新增
            </button>
          </div>
        </div>
      </form>
    </>
  );
}
