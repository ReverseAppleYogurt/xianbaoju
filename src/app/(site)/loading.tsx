function bar(width: number | string, height = 12) {
  return { borderRadius: 2, width, height };
}

const ROW_WIDTHS = [
  "62%",
  "38%",
  "74%",
  "46%",
  "58%",
  "33%",
  "68%",
  "52%",
  "44%",
  "70%",
  "36%",
  "56%",
  "64%",
  "41%",
  "71%",
  "29%",
  "53%",
  "76%",
  "48%",
  "35%",
  "61%",
  "43%",
  "79%",
  "31%",
  "66%",
  "49%",
  "57%",
  "34%",
  "72%",
  "45%",
];

/** 首页骨架：6 宫格快捷区 + 30 行列表 */
export default function HomeLoading() {
  return (
    <div aria-busy="true" aria-label="加载中">
      <div className="quick-grid">
        {Array.from({ length: 6 }, (_, i) => (
          <div key={`tile-${i}`} className="skeleton" style={bar("100%", 34)} />
        ))}
      </div>

      <ul className="list">
        {ROW_WIDTHS.map((width) => (
          <li
            key={width}
            style={{ display: "flex", alignItems: "center", gap: 14, padding: "7px 10px" }}
          >
            <span className="skeleton" style={{ ...bar(40, 40), flex: "0 0 auto" }} />
            <span
              style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", gap: 6 }}
            >
              <span className="skeleton" style={bar(width, 13)} />
              <span className="skeleton" style={bar("28%", 10)} />
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
