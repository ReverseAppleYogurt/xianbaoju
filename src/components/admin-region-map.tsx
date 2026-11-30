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
  zoomViewBox,
  type GeoScope,
  type ViewBox,
} from "@/lib/geo-map-data";

/**
 * 后台地域地图：服务端拿到 stat_events.region 文本后 SSR 出 SVG，客户端只改 viewBox。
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

export default function AdminRegionMap({ rows }: { rows: Array<{ label: string; pv: number }> }) {
  const aggregate = useMemo(() => aggregateRegionPoints(rows), [rows]);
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

  const active = aggregate.points.find((point) => point.key === activeKey) ?? null;
  const maxPv = Math.max(1, ...aggregate.points.map((point) => point.pv));
  const radiusOf = (pv: number) => 4 + Math.sqrt(pv / maxPv) * 10;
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
          滚轮缩放 · 拖动平移 · 悬停/点击单点查看浏览量 PV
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
          aria-label={`今日地域分布地图，${aggregate.points.length} 个地区`}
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
          {aggregate.points.map((point) => {
            const radius = radiusOf(point.pv);
            const selected = active?.key === point.key;
            return (
              <g
                key={point.key}
                role="button"
                tabIndex={0}
                aria-label={`${point.label} 浏览量 PV ${point.pv}`}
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
            <span className="mono">浏览量 PV {active.pv}</span>
            <span className="dim">
              {SCOPE_LABEL[active.scope]} · {active.fullLabel}
            </span>
          </>
        ) : (
          <span className="dim">悬停或点击圆点查看地区浏览量 PV。</span>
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
      </div>
      {aggregate.unmappedPv > 0 ? (
        <div className="dim" style={{ fontSize: 11, marginTop: 6 }}>
          另有 {aggregate.unmappedPv} PV 未能落点（本地/内网/未知或陌生国家），文字明细保留原值。
        </div>
      ) : null}
    </>
  );
}
