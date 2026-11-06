function bar(width: number | string, height = 12) {
  return { borderRadius: 2, width, height };
}

const ROW_WIDTHS = [
  "58%",
  "72%",
  "41%",
  "64%",
  "35%",
  "77%",
  "48%",
  "60%",
  "39%",
  "68%",
  "45%",
  "55%",
  "62%",
  "38%",
  "74%",
  "46%",
  "53%",
  "33%",
  "66%",
  "52%",
  "44%",
  "70%",
  "36%",
  "56%",
  "71%",
  "29%",
  "76%",
  "43%",
  "79%",
  "31%",
];

/** 频道页骨架：标题条 + 30 行列表 */
export default function ChannelLoading() {
  return (
    <div aria-busy="true" aria-label="加载中">
      <div className="section-title" style={{ marginTop: 0 }}>
        <span className="skeleton" style={{ ...bar(18, 18), flex: "0 0 auto" }} />
        <span className="skeleton" style={bar(96, 14)} />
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
