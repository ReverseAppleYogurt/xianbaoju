"use client";

import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import {
  aggregateRegionPoints,
  LAND_PATHS,
  lonLatToPoint,
  MAP_H,
  MAP_VIEW,
  MAP_W,
  panViewBox,
  planClickBadges,
  PROVINCE_PATHS,
  zoomViewBox,
  type GeoScope,
  type ViewBox,
} from "@/lib/geo-map-data";

/**
 * 后台地域地图：服务端拿到 stat_events.region 文本后 SSR 出 SVG，客户端只改 viewBox。
 * 轮廓为精细示意轮廓（非测绘边界），全部内联为 TS 常量：零外部资源、离线可用。
 * 交互（滚轮/按钮缩放、拖拽平移、悬停/点击选点）全部在 effect 与事件回调里，
 * 渲染阶段不碰 window/document；不引入外部脚本与 GeoJSON，符合 nonce CSP。
 */
const LON_LINES = [-120, -60, 0, 60, 120];
const LAT_LINES = [60, 30, 0, -30];
const ZOOM_STEP = 1.25;
const clamp01 = (value: number) => Math.min(1, Math.max(0, value));

const SCOPE_COLOR: Record<GeoScope, string> = {
  domestic: "var(--stamp)",
  overseas: "var(--archive)",
  coarse: "var(--mustard)",
};
const SCOPE_LABEL: Record<GeoScope, string> = {
  domestic: "国内省/市",
  overseas: "境外国家",
  coarse: "旧粗分",
};

export type RegionMapRow = { label: string; pv: number };
export type RegionClickRow = { label: string; clicks: number };
export type AdminRegionMapProps = {
  rows: RegionMapRow[];
  /** 可选转链点击行；不传时组件行为与旧版完全一致。 */
  clickRows?: RegionClickRow[];
};

export default function AdminRegionMap({ rows, clickRows }: AdminRegionMapProps) {
  const aggregate = useMemo(() => aggregateRegionPoints(rows), [rows]);
  // 转链点击复用同一套「region 文本 → point.key」聚合口径，只把计数维度换成 clicks。
  const clickAggregate = useMemo(
    () =>
      aggregateRegionPoints((clickRows ?? []).map((row) => ({ label: row.label, pv: row.clicks }))),
    [clickRows]
  );
  const clickByKey = useMemo(
    () => new Map(clickAggregate.points.map((point) => [point.key, point.pv])),
    [clickAggregate]
  );
  // 徽标以 click 自身落点为锚。PV 省市点与 click 大区点的 key 命名空间不同，
  // 不能按 PV 点过滤 click（GeoIP 可用时那样会一个徽标都不渲染）。
  const badges = useMemo(
    () => planClickBadges(clickAggregate.points, aggregate.points),
    [clickAggregate, aggregate]
  );
  const [view, setView] = useState<ViewBox>(() => MAP_VIEW);
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<{
    clientX: number;
    clientY: number;
    view: ViewBox;
    moved: boolean;
  } | null>(null);
  const suppressClickRef = useRef(false);

  useEffect(() => {
    const element = wrapRef.current;
    if (!element) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const rect = element.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      const px = clamp01((event.clientX - rect.left) / rect.width);
      const py = clamp01((event.clientY - rect.top) / rect.height);
      const factor = event.deltaY < 0 ? ZOOM_STEP : 1 / ZOOM_STEP;
      setView((current) =>
        zoomViewBox(current, factor, {
          x: current.x + px * current.w,
          y: current.y + py * current.h,
        })
      );
    };
    element.addEventListener("wheel", onWheel, { passive: false });
    return () => element.removeEventListener("wheel", onWheel);
  }, []);

  const onPointerDown = (event: ReactPointerEvent<SVGSVGElement>) => {
    if (event.button !== 0) return;
    dragRef.current = {
      clientX: event.clientX,
      clientY: event.clientY,
      view,
      moved: false,
    };
    suppressClickRef.current = false;
    setDragging(true);
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const onPointerMove = (event: ReactPointerEvent<SVGSVGElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    const rect = event.currentTarget.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const dx = (event.clientX - drag.clientX) * (drag.view.w / rect.width);
    const dy = (event.clientY - drag.clientY) * (drag.view.h / rect.height);
    if (Math.abs(dx) > 2 || Math.abs(dy) > 2) drag.moved = true;
    setView(panViewBox(drag.view, -dx, -dy));
  };

  const finishDrag = (event: ReactPointerEvent<SVGSVGElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    suppressClickRef.current = drag.moved;
    dragRef.current = null;
    setDragging(false);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  const activePv = aggregate.points.find((point) => point.key === activeKey) ?? null;
  const activeClick = clickAggregate.points.find((point) => point.key === activeKey) ?? null;
  // click-only 大区（PV 省市点里没有同 key）也要能选中，否则标注点不可查看。
  const active = activePv ?? activeClick;
  const activeClicks = activeClick?.pv ?? 0;
  const maxPv = Math.max(1, ...aggregate.points.map((point) => point.pv));
  const radiusOf = (pv: number) => 4 + Math.sqrt(pv / maxPv) * 10;
  const badgeText = (clicks: number) =>
    clicks >= 1000 ? `${(clicks / 1000).toFixed(1)}k` : `${clicks}`;
  const selectPoint = (key: string) => {
    if (suppressClickRef.current) {
      suppressClickRef.current = false;
      return;
    }
    setActiveKey(key);
  };

  return (
    <>
      <div
        style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 8, flexWrap: "wrap" }}
      >
        <button
          type="button"
          className="btn"
          aria-label="放大地图"
          onClick={() => setView((current) => zoomViewBox(current, ZOOM_STEP))}
        >
          ＋
        </button>
        <button
          type="button"
          className="btn"
          aria-label="缩小地图"
          onClick={() => setView((current) => zoomViewBox(current, 1 / ZOOM_STEP))}
        >
          －
        </button>
        <button
          type="button"
          className="btn"
          aria-label="重置地图视图"
          onClick={() => setView(MAP_VIEW)}
        >
          重置
        </button>
        <span className="dim" style={{ fontSize: 12 }}>
          {clickRows
            ? "滚轮缩放 · 拖动平移 · 悬停/点击单点查看浏览量 PV（页面浏览量）与转链点击"
            : "滚轮缩放 · 拖动平移 · 悬停/点击单点查看浏览量 PV（页面浏览量）"}
        </span>
      </div>

      <div
        ref={wrapRef}
        style={{
          border: "1px solid var(--line)",
          background: "var(--paper-sink)",
          borderRadius: 4,
          overflow: "hidden",
        }}
      >
        <svg
          viewBox={`${view.x} ${view.y} ${view.w} ${view.h}`}
          role="group"
          aria-label={`今日地域分布地图，${aggregate.points.length} 个地区${clickRows ? "，含转链点击标注" : ""}`}
          style={{
            width: "100%",
            height: "auto",
            display: "block",
            touchAction: "none",
            cursor: dragging ? "grabbing" : "grab",
          }}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={finishDrag}
          onPointerCancel={finishDrag}
        >
          {LON_LINES.map((lon) => {
            const { x } = lonLatToPoint(lon, 0);
            return (
              <line
                key={`lon-${lon}`}
                x1={x}
                y1={0}
                x2={x}
                y2={MAP_H}
                stroke="var(--line)"
                strokeWidth={1}
                opacity={0.45}
              />
            );
          })}
          {LAT_LINES.map((lat) => {
            const { y } = lonLatToPoint(0, lat);
            return (
              <line
                key={`lat-${lat}`}
                x1={0}
                y1={y}
                x2={MAP_W}
                y2={y}
                stroke="var(--line)"
                strokeWidth={1}
                opacity={0.45}
              />
            );
          })}
          {LAND_PATHS.map((path, index) => (
            <path
              key={`land-${index}`}
              d={path}
              fill="var(--paper)"
              stroke="var(--line)"
              strokeWidth={1}
              opacity={0.7}
            />
          ))}
          {/* 省级精细示意轮廓：非测绘边界；先填同色纸面，再画更浅的省界，避免压过数据点。 */}
          {PROVINCE_PATHS.map((path, index) => (
            <path key={`province-fill-${index}`} d={path} fill="var(--paper)" stroke="none" />
          ))}
          {PROVINCE_PATHS.map((path, index) => (
            <path
              key={`province-line-${index}`}
              d={path}
              fill="none"
              stroke="var(--line)"
              strokeWidth={0.8}
              opacity={0.5}
            />
          ))}
          {aggregate.points.map((point) => {
            const radius = radiusOf(point.pv);
            const selected = active?.key === point.key;
            return (
              <g
                key={point.key}
                role="button"
                tabIndex={0}
                aria-label={`${point.label} 浏览量 PV ${point.pv}${clickByKey.has(point.key) ? ` 转链点击 ${clickByKey.get(point.key)}` : ""}`}
                onMouseEnter={() => setActiveKey(point.key)}
                onFocus={() => setActiveKey(point.key)}
                onClick={() => selectPoint(point.key)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    selectPoint(point.key);
                  }
                }}
                style={{ cursor: "pointer" }}
              >
                <circle cx={point.x} cy={point.y} r={radius + 6} fill="transparent" />
                <circle
                  cx={point.x}
                  cy={point.y}
                  r={radius}
                  fill={SCOPE_COLOR[point.scope]}
                  fillOpacity={0.85}
                  stroke="var(--paper)"
                  strokeWidth={1.5}
                />
                {selected ? (
                  <circle
                    cx={point.x}
                    cy={point.y}
                    r={radius + 3}
                    fill="none"
                    stroke="var(--ink)"
                    strokeWidth={2}
                  />
                ) : null}
              </g>
            );
          })}
          {/* 转链点击独立标注层：click 落点右上角的数字徽标；click 与 PV 粒度不同时落在各自大区锚点。 */}
          {clickRows
            ? badges.map((badge) => {
                const badgeX = badge.x;
                const badgeY = badge.y;
                const selected = activeKey === badge.key;
                return (
                  <g
                    key={`click-${badge.key}`}
                    role="button"
                    tabIndex={0}
                    aria-label={`${badge.label} 转链点击 ${badge.clicks}`}
                    onMouseEnter={() => setActiveKey(badge.key)}
                    onFocus={() => setActiveKey(badge.key)}
                    onClick={() => selectPoint(badge.key)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        selectPoint(badge.key);
                      }
                    }}
                    style={{ cursor: "pointer" }}
                  >
                    <circle
                      cx={badgeX}
                      cy={badgeY}
                      r={9}
                      fill="var(--paper)"
                      stroke="var(--mustard)"
                      strokeWidth={1.5}
                    />
                    <text
                      x={badgeX}
                      y={badgeY + 3}
                      textAnchor="middle"
                      fontSize={9}
                      fill="var(--ink)"
                      className="mono"
                    >
                      {badgeText(badge.clicks)}
                    </text>
                    {selected ? (
                      <circle
                        cx={badgeX}
                        cy={badgeY}
                        r={12}
                        fill="none"
                        stroke="var(--ink)"
                        strokeWidth={1.5}
                      />
                    ) : null}
                  </g>
                );
              })
            : null}
        </svg>
      </div>

      <div
        aria-live="polite"
        style={{
          display: "flex",
          gap: 12,
          flexWrap: "wrap",
          alignItems: "center",
          marginTop: 10,
          fontSize: 13,
        }}
      >
        {active ? (
          <>
            <b>{active.label}</b>
            <span className="mono">浏览量 PV（页面浏览量） {activePv?.pv ?? 0}</span>
            {clickRows ? <span className="mono">转链点击 {activeClicks}</span> : null}
            <span className="dim">
              {SCOPE_LABEL[active.scope]} · {active.fullLabel}
            </span>
          </>
        ) : (
          <span className="dim">
            {clickRows
              ? "悬停或点击圆点查看地区浏览量 PV（页面浏览量）与转链点击。"
              : "悬停或点击圆点查看地区浏览量 PV（页面浏览量）。"}
          </span>
        )}
      </div>
      <div style={{ display: "flex", gap: 12, flexWrap: "wrap", marginTop: 6, fontSize: 11 }}>
        {(Object.keys(SCOPE_COLOR) as GeoScope[]).map((scope) => (
          <span key={scope} style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
            <span
              style={{
                width: 9,
                height: 9,
                background: SCOPE_COLOR[scope],
                display: "inline-block",
              }}
            />
            {SCOPE_LABEL[scope]}
          </span>
        ))}
        {clickRows ? (
          <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
            <span
              style={{
                width: 9,
                height: 9,
                borderRadius: "50%",
                border: "1.5px solid var(--mustard)",
                display: "inline-block",
              }}
            />
            转链点击（数字徽标）
          </span>
        ) : null}
      </div>
      {aggregate.unmappedPv > 0 ? (
        <div className="dim" style={{ fontSize: 11, marginTop: 6 }}>
          另有 {aggregate.unmappedPv} PV 未能落点（本地/内网/未知或陌生国家），文字明细保留原值。
        </div>
      ) : null}
      {clickRows && clickAggregate.unmappedPv > 0 ? (
        <div className="dim" style={{ fontSize: 11, marginTop: 6 }}>
          另有 {clickAggregate.unmappedPv} 次转链点击未能落点，文字明细保留原值。
        </div>
      ) : null}
    </>
  );
}
