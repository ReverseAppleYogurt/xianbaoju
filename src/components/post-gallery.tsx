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
  const drag = useRef<{ x: number; y: number } | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  const close = useCallback(() => {
    setOpen(-1);
    setZoom(1);
    setXY({ x: 0, y: 0 });
  }, []);

  // 打开时聚焦关闭按钮；关闭后把焦点还给触发的缩略图（aria-modal 对话框必须管理焦点）
  useEffect(() => {
    if (open >= 0) {
      closeBtnRef.current?.focus();
      return;
    }
    triggerRef.current?.focus();
    triggerRef.current = null;
  }, [open]);

  useEffect(() => {
    if (open < 0) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
      if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
        setOpen((i) =>
          e.key === "ArrowRight" ? Math.min(images.length - 1, i + 1) : Math.max(0, i - 1)
        );
        // 切图必须复位缩放/位移，否则下一张会沿用上一张的放大状态
        setZoom(1);
        setXY({ x: 0, y: 0 });
      }
    };
    document.addEventListener("keydown", onKey);
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = "";
    };
  }, [open, images.length, close]);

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
            onClick={(e) => e.stopPropagation()}
            onWheel={(e) => {
              const next = Math.min(4, Math.max(1, zoom - e.deltaY * 0.0015 * zoom));
              setZoom(next);
            }}
            onPointerDown={(e) => {
              drag.current = { x: e.clientX - xy.x, y: e.clientY - xy.y };
              e.currentTarget.setPointerCapture(e.pointerId);
            }}
            onPointerMove={(e) => {
              if (drag.current)
                setXY({ x: e.clientX - drag.current.x, y: e.clientY - drag.current.y });
            }}
            onPointerUp={() => {
              drag.current = null;
            }}
            onPointerCancel={() => {
              drag.current = null;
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
                style={{
                  transform: `translate(${xy.x}px, ${xy.y}px) scale(${zoom})`,
                  touchAction: "pinch-zoom",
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
          <span className="lightbox-count" aria-live="polite">
            {open + 1} / {images.length}
          </span>
        </div>
      ) : null}
    </>
  );
}
