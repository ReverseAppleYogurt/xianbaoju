import { previewSource } from "@/lib/preview";

export const dynamic = "force-dynamic";

const PRESETS: Record<string, string> = {
  html: '{\n  "item": "ul.new-post > li.article-list",\n  "title": "p.title a",\n  "titleAttr": "title",\n  "link": "p.title a",\n  "category": "span.badge-cat",\n  "authorAttr": "data-louzhu",\n  "limit": 8,\n  "pages": 2,\n  "maxPerAuthor": 2,\n  "detail": true,\n  "detailSelector": ".article-content"\n}',
  rss: '{"limit": 8}',
  json: '{"itemsPath": "data.list", "titlePath": "title", "urlPath": "url", "descPath": "desc"}',
  weibo: '{"mode": "search", "keyword": "线报", "limit": 8, "excludeKeywords": "抽奖,助力"}',
  demo: '{"deck": 0}',
};

export default async function SourceDebug({
  searchParams,
}: {
  searchParams: Promise<{ type?: string; url?: string; config?: string }>;
}) {
  const sp = await searchParams;
  const type = sp.type || "html";
  const url = sp.url || "";
  const config = sp.config ?? PRESETS[type] ?? "{}";
  const result = url ? await previewSource({ type, url, config }) : null;

  return (
    <>
      <div className="section-title" style={{ marginTop: 0 }}>
        源调试
        <span className="dim" style={{ fontSize: 12, letterSpacing: 0 }}>
          只抓取与解析，不入库；确认选择器后回「采集」页新增
        </span>
      </div>

      <form className="panel" method="get" style={{ padding: 16, marginBottom: 18 }}>
        <div className="form-row">
          <div className="field">
            <label htmlFor="type">类型</label>
            <select id="type" name="type" defaultValue={type}>
              {Object.keys(PRESETS).map((t) => (
                <option key={t} value={t}>
                  {t}
                </option>
              ))}
            </select>
          </div>
          <div className="field" style={{ gridColumn: "span 2" }}>
            <label htmlFor="url">地址（demo 可留空）</label>
            <input id="url" name="url" defaultValue={url} placeholder="https://news.ixbk.net/" />
          </div>
        </div>
        <div className="field">
          <label htmlFor="config">config（JSON）</label>
          <textarea id="config" name="config" defaultValue={config} style={{ minHeight: 110 }} />
          <div className="dim" style={{ fontSize: 12, marginTop: 6 }}>
            {`html：pages 往后翻页、maxPerAuthor 每作者限流、detail 进详情页取正文｜weibo：{"mode":"search","keyword":"线报"} 或 {"mode":"author","names":"博主昵称","uids":"微博uid"}`}
          </div>
        </div>
        <button className="btn btn-primary" type="submit">
          试抓一次
        </button>
      </form>

      {result && (
        <>
          {result.error ? (
            <div className="notice warn">
              解析失败：{result.error}（{result.elapsedMs}ms）
            </div>
          ) : (
            <div className="notice">
              解析到 <b>{result.count}</b> 条，耗时 {result.elapsedMs}ms，下面展示前{" "}
              {result.items.length} 条。
            </div>
          )}

          {result.items.length > 0 && (
            <table className="table">
              <thead>
                <tr>
                  <th style={{ width: 40 }}>#</th>
                  <th>标题</th>
                  <th style={{ width: 90 }}>栏目</th>
                  <th style={{ width: 70 }}>平台</th>
                  <th style={{ width: 70 }}>价格</th>
                  <th style={{ width: 220 }}>链接</th>
                </tr>
              </thead>
              <tbody>
                {result.items.map((item, i) => (
                  <tr key={i}>
                    <td className="mono">{i + 1}</td>
                    <td>{item.title}</td>
                    <td className="dim">{item.category || "—"}</td>
                    <td>{item.platform || "—"}</td>
                    <td className="mono">{item.price ?? "—"}</td>
                    <td
                      className="mono dim"
                      style={{ maxWidth: 220, overflow: "hidden", textOverflow: "ellipsis" }}
                    >
                      {item.url || "—"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          {result.items.some((i) => i.description) && (
            <>
              <div className="section-title">正文抽样</div>
              <div
                className="panel"
                style={{
                  padding: 14,
                  fontSize: 13,
                  lineHeight: 1.9,
                  color: "var(--color-text-secondary)",
                }}
              >
                {(result.items.find((i) => i.description)?.description ?? "").slice(0, 600)}
              </div>
            </>
          )}
        </>
      )}
    </>
  );
}
