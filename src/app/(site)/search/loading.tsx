function bar(width: number | string, height = 12) {
  return { borderRadius: 2, width, height };
}

const ROW_WIDTHS = [
  "66%",
  "45%",
  "73%",
  "38%",
  "59%",
  "81%",
  "42%",
  "63%",
  "50%",
  "35%",
  "62%",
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
  "41%",
  "64%",
  "71%",
  "29%",
  "53%",
  "76%",
  "48%",
  "61%",
  "43%",
];

/** 搜索页骨架：标题条 + 30 行列表 */
export default function SearchLoading() {
  return (
    <div aria-busy="true" aria-label="加载中">
      <div className="section-title" style={{ marginTop: 0 }}>
        <span className="skeleton" style={bar(120, 14)} />
      </div>

      <ul className="list">
        {ROW_WIDTHS.map((width) => (
          <li
            key={width}
            style={{ display: "flex", alignItems: "center", gap: 14, padding: "7px 10px" }}
          >
            <span className="skeleton" style={{ ...bar(18, 18), flex: "0 0 auto" }} />
            <span className="skeleton" style={{ ...bar(width, 13), flex: "1 1 auto" }} />
            <span className="skeleton" style={{ ...bar(56, 10), flex: "0 0 auto" }} />
          </li>
        ))}
      </ul>
    </div>
  );
}
