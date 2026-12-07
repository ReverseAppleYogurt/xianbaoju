function bar(width: number | string, height = 12) {
  return { borderRadius: 2, width, height };
}

const BODY_WIDTHS = ["100%", "96%", "100%", "92%", "64%"];
const META_WIDTHS = [56, 92, 68, 60];
const ACTION_WIDTHS = [104, 92, 96, 120];

/** 详情页骨架：面包屑 + 标题两条 + 元信息 + 正文 5 行 + 操作条 */
export default function PostLoading() {
  return (
    <div aria-busy="true" aria-label="加载中">
      <div className="crumbs">
        <span className="skeleton" style={bar("180px", 12)} />
      </div>

      <article>
        <header className="post-head">
          <div className="post-title">
            <div className="skeleton" style={{ ...bar("88%", 24), marginBottom: 10 }} />
            <div className="skeleton" style={bar("52%", 24)} />
          </div>

          <div className="post-meta">
            {META_WIDTHS.map((width, i) => (
              <span key={`meta-${width}-${i}`} className="skeleton" style={bar(width, 12)} />
            ))}
          </div>
        </header>

        <div className="post-body">
          {BODY_WIDTHS.map((width, i) => (
            <div
              key={`body-${width}-${i}`}
              className="skeleton"
              style={{ ...bar(width, 14), marginBottom: 10 }}
            />
          ))}
        </div>

        <div className="post-actions">
          {ACTION_WIDTHS.map((width, i) => (
            <span key={`action-${width}-${i}`} className="skeleton" style={bar(width, 32)} />
          ))}
        </div>
      </article>
    </div>
  );
}
