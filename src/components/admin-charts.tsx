/**
 * 后台统计图表：服务端渲染的纯 SVG，零客户端脚本、零新依赖。
 * 适配生产 CSP（script-src nonce + strict-dynamic、无 unsafe-inline style 元素）：
 * 颜色全部走 CSS 变量，尺寸/坐标用 style 属性（style-src-attr unsafe-inline 已放行）。
 */
import type { CSSProperties } from "react";

export type TrendPoint = {
  stat_date: string;
  pv: number;
  uv: number;
  clicks: number;
};

const SERIES = [
  { key: "pv", label: "PV 页面浏览量", color: "var(--stamp)" },
  { key: "uv", label: "UV 独立访客数", color: "var(--archive)" },
  { key: "clicks", label: "点击", color: "var(--mustard)" },
] as const;

const gridLine: CSSProperties = { stroke: "var(--line)", strokeWidth: 1 };
const axisText: CSSProperties = {
  fill: "var(--ink-faint)",
  fontSize: 10,
  fontFamily: "ui-monospace, SFMono-Regular, monospace",
};

/** 折线图：PV / UV / 点击 三条线，共用一个自适应纵轴 */
export function TrendChart({ points }: { points: TrendPoint[] }) {
  if (points.length === 0) return null;
  const W = 720;
  const H = 220;
  const padL = 42;
  const padR = 12;
  const padT = 14;
  const padB = 28;
  const innerW = W - padL - padR;
  const innerH = H - padT - padB;
  const max = Math.max(1, ...points.flatMap((p) => [p.pv, p.uv, p.clicks]));
  const x = (i: number) =>
    padL + (points.length === 1 ? innerW / 2 : (i / (points.length - 1)) * innerW);
  const y = (v: number) => padT + innerH - (v / max) * innerH;
  const step = Math.max(1, Math.ceil(points.length / 6));
  const labelEvery = points.length <= 12 ? 1 : step;

  return (
    <svg
      viewBox={`0 0 ${W} ${H}`}
      role="img"
      aria-label={`趋势折线图（PV 页面浏览量 / UV 独立访客数 / 点击），共 ${points.length} 天`}
      style={{ width: "100%", height: "auto", display: "block" }}
    >
      {[0, 0.25, 0.5, 0.75, 1].map((frac) => {
        const gy = padT + innerH * frac;
        const val = Math.round(max * (1 - frac));
        return (
          <g key={frac}>
            <line x1={padL} y1={gy} x2={W - padR} y2={gy} style={gridLine} />
            <text x={padL - 6} y={gy + 3} textAnchor="end" style={axisText}>
              {val}
            </text>
          </g>
        );
      })}
      {SERIES.map((s) => {
        const d = points.map((p, i) => `${i === 0 ? "M" : "L"}${x(i)},${y(p[s.key])}`).join(" ");
        return (
          <g key={s.key}>
            <path
              d={d}
              fill="none"
              stroke={s.color}
              strokeWidth={2}
              strokeLinejoin="round"
              strokeLinecap="round"
            />
            {points.length === 1 ? (
              <circle cx={x(0)} cy={y(points[0][s.key])} r={4} fill={s.color} />
            ) : null}
          </g>
        );
      })}
      {points.map((p, i) =>
        i % labelEvery === 0 || i === points.length - 1 ? (
          <text key={p.stat_date} x={x(i)} y={H - 8} textAnchor="middle" style={axisText}>
            {p.stat_date.slice(5)}
          </text>
        ) : null
      )}
    </svg>
  );
}

export function ChartLegend() {
  return (
    <div style={{ display: "flex", gap: 16, marginBottom: 8, fontSize: 12 }}>
      {SERIES.map((s) => (
        <span key={s.key} style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
          <span
            style={{
              width: 12,
              height: 3,
              background: s.color,
              display: "inline-block",
            }}
          />
          {s.label}
        </span>
      ))}
    </div>
  );
}

/** 水平柱状图：频道点击 / 来源 PV 等分类对比 */
export function BarChart({
  rows,
  color = "var(--stamp)",
  valueLabel = "数值",
  labelWidth = 92,
  hintWidth = 46,
}: {
  rows: Array<{ label: string; value: number; hint?: string }>;
  color?: string;
  valueLabel?: string;
  /** 标签列宽；IP 面板传更宽以完整显示完整 IP（含 IPv6），其它面板沿用默认 92 */
  labelWidth?: number;
  /** 次级说明列宽；IP 面板传更宽以完整显示 GeoIP 地址，其它面板沿用默认 46 */
  hintWidth?: number;
}) {
  if (rows.length === 0) return null;
  const max = Math.max(1, ...rows.map((r) => r.value));
  return (
    <div
      role="img"
      aria-label={`${valueLabel}柱状图，${rows.length} 项；${rows
        .slice(0, 3)
        .map((r) => `${r.label} ${r.value}`)
        .join("，")}`}
      style={{ display: "flex", flexDirection: "column", gap: 6 }}
    >
      {rows.map((r, i) => (
        <div key={`${r.label}-${i}`} style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <span
            className="mono dim"
            style={{
              width: labelWidth,
              flexShrink: 0,
              fontSize: 12,
              overflow: "hidden",
              textOverflow: "ellipsis",
            }}
            title={r.label}
          >
            {r.label}
          </span>
          <div
            style={{
              flex: 1,
              height: 14,
              background: "var(--paper-sink)",
              borderRadius: 2,
              overflow: "hidden",
            }}
          >
            <div
              style={{
                width: `${(r.value / max) * 100}%`,
                height: "100%",
                background: i === 0 ? color : "var(--faded)",
              }}
            />
          </div>
          <span className="mono" style={{ width: 44, textAlign: "right", fontSize: 12 }}>
            {r.value}
          </span>
          {r.hint ? (
            <span className="dim" style={{ width: hintWidth, textAlign: "right", fontSize: 11 }}>
              {r.hint}
            </span>
          ) : null}
        </div>
      ))}
      <div className="dim" style={{ fontSize: 11, marginTop: 2 }}>
        {valueLabel}
      </div>
    </div>
  );
}

/** 占比条：来源分布的单条堆叠图，避免引入饼图库的额外复杂度 */
export function ShareBar({
  parts,
}: {
  parts: Array<{ label: string; value: number; color: string }>;
}) {
  const total = parts.reduce((s, p) => s + p.value, 0);
  if (total <= 0) return null;
  return (
    <>
      <div
        role="img"
        aria-label={`来源占比图：${parts
          .map((p) => `${p.label} ${((p.value / total) * 100).toFixed(1)}%`)
          .join("，")}`}
        style={{
          display: "flex",
          width: "100%",
          height: 20,
          borderRadius: 2,
          overflow: "hidden",
          background: "var(--paper-sink)",
        }}
      >
        {parts.map((p) => (
          <div
            key={p.label}
            title={`${p.label}: ${p.value} (${((p.value / total) * 100).toFixed(1)}%)`}
            style={{ width: `${(p.value / total) * 100}%`, background: p.color }}
          />
        ))}
      </div>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 14, marginTop: 8, fontSize: 12 }}>
        {parts.map((p) => (
          <span key={p.label} style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
            <span style={{ width: 10, height: 10, background: p.color, display: "inline-block" }} />
            {p.label} {((p.value / total) * 100).toFixed(1)}%
          </span>
        ))}
      </div>
    </>
  );
}

/**
 * 九宫格点击热力：把视口 3×3 分桶的点击量画成色块矩阵（左上=1 … 右下=9）。
 * 色深按占比线性映射，最大值占满主题色、0 值沉底色；纯 SVG/Div，无客户端脚本。
 */
export function GridHeat({ grid, valueLabel = "点击量" }: { grid: number[]; valueLabel?: string }) {
  if (grid.length !== 9) return null;
  const max = Math.max(1, ...grid);
  const total = grid.reduce((s, v) => s + v, 0);
  if (total <= 0) return null;
  return (
    <div
      role="img"
      aria-label={`九宫格点击热力：${grid.map((v, i) => `格${i + 1} ${v}`).join("，")}`}
      style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: 4, maxWidth: 320 }}
    >
      {grid.map((v, i) => {
        const ratio = v / max;
        return (
          <div
            key={i}
            title={`格${i + 1}：${v} 次（${((v / total) * 100).toFixed(1)}%）`}
            style={{
              background: "var(--paper-sink)",
              borderRadius: 3,
              minHeight: 56,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              fontSize: 12,
              position: "relative",
            }}
          >
            {/* 强度层：主题色 + opacity 线性映射（不用 color-mix，兼容旧内核） */}
            <div
              style={{
                position: "absolute",
                inset: 0,
                background: "var(--stamp)",
                opacity: ratio * 0.85,
                borderRadius: 3,
              }}
            />
            <span style={{ position: "relative" }}>{v}</span>
          </div>
        );
      })}
      <div className="dim" style={{ fontSize: 11, gridColumn: "1 / -1", marginTop: 2 }}>
        {valueLabel}（左上=视口左上角，共 {total} 次）
      </div>
    </div>
  );
}
