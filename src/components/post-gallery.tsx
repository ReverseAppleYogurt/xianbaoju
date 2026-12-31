"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { PostImage } from "@/lib/types";

/**
 * 详情页图集 + 灯箱。
 *
 * 用原生 <img> 而不是 next/image：详情页要的是原图（对标站是 2000px 的 mw2000），
 * 再走 optimizer 会在缩放/拖拽时反复转码。列表页已改成零图，图片只在这里展示。
 */
export default function PostGallery({
  images,
  alt = "线报",
  alts,
}: {
  images: PostImage[];
  alt?: string;
  alts?: string[];
}) {
  const [open, setOpen] = useState(-1);
  const [zoom, setZoom] = useState(1);
  const [xy, setXY] = useState({ x: 0, y: 0 });
  const [failed, setFailed] = useState<Record<number, boolean>>({});
  // cursor 比较要参与渲染，不能用 ref（react-hooks/refs），用 state 镜像初始缩放
  const [initialZoom, setInitialZoom] = useState(1);
  const drag = useRef<{ x: number; y: number; startX: number; startY: number } | null>(null);
  const suppressClick = useRef(false);
  // 灯箱 zoom=1 的 fit 基准与对应初始平移（onLoad 按图片真实尺寸计算）
  const initialZoomRef = useRef(1);
  const initialXYRef = useRef({ x: 0, y: 0 });
  const wasOpen = useRef(false);
  const closeBtnRef = useRef<HTMLButtonElement>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  const close = useCallback(() => {
    setOpen(-1);
    setZoom(1);
    setXY({ x: 0, y: 0 });
  }, []);

  const showPrev = useCallback(() => {
    if (!images.length) return;
    setOpen((i) => (i <= 0 ? images.length - 1 : i - 1));
    setZoom(1);
    setXY({ x: 0, y: 0 });
  }, [images.length]);

  const showNext = useCallback(() => {
    if (!images.length) return;
    setOpen((i) => (i >= images.length - 1 ? 0 : i + 1));
    setZoom(1);
    setXY({ x: 0, y: 0 });
  }, [images.length]);

  // 灯箱打开/切图时图片重挂载触发 onLoad：按真实尺寸算初始布局。
  // 竖长图在 zoom=1 下被 max-height:92vh fit 得很窄，点开比内嵌还小 —— 因此初始缩放
  // 直接补齐到内嵌全宽（不小于内嵌），再往上是滚轮/双击继续放大。
  const applyInitialLayout = useCallback((img: HTMLImageElement) => {
    const nw = img.naturalWidth;
    const nh = img.naturalHeight;
    if (!nw || !nh) return;
    const availW = window.innerWidth * 0.92;
    const availH = window.innerHeight * 0.92;
    // zoom=1 时 CSS(max-width:92vw; max-height:92vh) 的 fit 基准显示宽
    const fitW = Math.min(availW, (availH * nw) / nh);
    const initialZoom = Math.min(4, Math.max(1, availW / fitW));
    const fitH = (fitW * nh) / nw;
    const displayH = fitH * initialZoom;
    // 初始平移顶对齐：显示高超出视口时把图往下推，让顶部可见
    const y = displayH > window.innerHeight ? (displayH - window.innerHeight) / 2 : 0;
    initialZoomRef.current = initialZoom;
    initialXYRef.current = { x: 0, y };
    setInitialZoom(initialZoom);
    setZoom(initialZoom);
    setXY({ x: 0, y });
  }, []);

  // 灯箱打开时聚焦关闭按钮；切图时保持当前焦点，否则底部按钮连续点击会被抢走焦点
  useEffect(() => {
    if (open >= 0) {
      if (!wasOpen.current) {
        closeBtnRef.current?.focus();
        wasOpen.current = true;
      }
      return;
    }
    wasOpen.current = false;
    triggerRef.current?.focus();
    triggerRef.current = null;
  }, [open]);

  useEffect(() => {
    if (open < 0) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
      if (e.key === "ArrowRight") {
        e.preventDefault();
        showNext();
      }
      if (e.key === "ArrowLeft") {
        e.preventDefault();
        showPrev();
      }
    };
    document.addEventListener("keydown", onKey);
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = "";
    };
  }, [open, close, showNext, showPrev]);

  if (!images.length) return null;

  const current = open >= 0 ? images[open] : null;

  return (
    <>
      <div className="post-gallery">
        {images.map((img, i) => {
          const first = i === 0;
          return (
            <button
              key={img.id || img.url}
              type="button"
              className={`post-gallery-item${first ? " is-lead" : ""}`}
              onClick={(e) => {
                triggerRef.current = e.currentTarget;
                setOpen(i);
              }}
              aria-label={`放大：${alts?.[i] ?? `${alt} 图 ${i + 1}`}`}
            >
              {failed[i] ? (
                <span className="img-failed" aria-hidden="true" />
              ) : (
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  src={img.url}
                  alt={alts?.[i] ?? `${alt} 图 ${i + 1}`}
                  width={img.width || undefined}
                  height={img.height || undefined}
                  loading={first ? "eager" : "lazy"}
                  decoding="async"
                  referrerPolicy="no-referrer"
                  onError={() => setFailed((s) => ({ ...s, [i]: true }))}
                />
              )}
            </button>
          );
        })}
      </div>

      {current ? (
        <div className="lightbox" role="dialog" aria-modal="true" onClick={close}>
          <div
            className="lightbox-stage"
            onClick={(e) => {
              e.stopPropagation();
              if (suppressClick.current) {
                suppressClick.current = false;
                return;
              }
              // 只有图片两侧的空白才切图；点到图片或失败占位图时不切
              if (e.target !== e.currentTarget) return;
              const rect = e.currentTarget.getBoundingClientRect();
              if (e.clientX < rect.left + rect.width / 2) showPrev();
              else showNext();
            }}
            onWheel={(e) => {
              const next = Math.min(4, Math.max(1, zoom - e.deltaY * 0.0015 * zoom));
              setZoom(next);
            }}
            onPointerDown={(e) => {
              drag.current = {
                x: e.clientX - xy.x,
                y: e.clientY - xy.y,
                startX: e.clientX,
                startY: e.clientY,
              };
              suppressClick.current = false;
              e.currentTarget.setPointerCapture(e.pointerId);
            }}
            onPointerMove={(e) => {
              if (!drag.current) return;
              if (
                Math.abs(e.clientX - drag.current.startX) > 4 ||
                Math.abs(e.clientY - drag.current.startY) > 4
              ) {
                suppressClick.current = true;
              }
              setXY({ x: e.clientX - drag.current.x, y: e.clientY - drag.current.y });
            }}
            onPointerUp={() => {
              drag.current = null;
            }}
            onPointerCancel={() => {
              drag.current = null;
              suppressClick.current = false;
            }}
          >
            {failed[open] ? (
              <span className="img-failed" aria-hidden="true" />
            ) : (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={current.url}
                alt={alts?.[open] ?? `${alt} 大图`}
                referrerPolicy="no-referrer"
                draggable={false}
                // 缩略图已失败的大图直接显示失败态；灯箱里加载失败也回退，不再破图
                onError={() => setFailed((s) => ({ ...s, [open]: true }))}
                onLoad={(e) => applyInitialLayout(e.currentTarget)}
                onClick={(e) => {
                  e.stopPropagation();
                  if (suppressClick.current) {
                    suppressClick.current = false;
                    return;
                  }
                  // 已放大 → 还原到初始 fit；未放大 → 双倍初始缩放继续放大
                  if (zoom > initialZoomRef.current + 0.01) {
                    setZoom(initialZoomRef.current);
                    setXY(initialXYRef.current);
                  } else {
                    setZoom(Math.min(4, initialZoomRef.current * 2));
                  }
                }}
                style={{
                  transform: `translate(${xy.x}px, ${xy.y}px) scale(${zoom})`,
                  touchAction: "pinch-zoom",
                  cursor: zoom > initialZoom + 0.01 ? "zoom-out" : "zoom-in",
                }}
              />
            )}
          </div>
          <button
            ref={closeBtnRef}
            type="button"
            className="lightbox-close"
            onClick={close}
            aria-label="关闭"
          >
            ×
          </button>
          <div
            className="lightbox-nav"
            role="group"
            aria-label="图片切换"
            onClick={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              className="lightbox-nav-btn"
              onClick={showPrev}
              aria-label="上一张"
            >
              ‹
            </button>
            <button
              type="button"
              className="lightbox-nav-btn"
              onClick={showNext}
              aria-label="下一张"
            >
              ›
            </button>
          </div>
          <span className="lightbox-count" aria-live="polite">
            {open + 1} / {images.length}
          </span>
        </div>
      ) : null}
    </>
  );
}
