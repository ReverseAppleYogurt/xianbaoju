"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { safeColor } from "@/lib/safe-url";

export type ChannelBarItem = {
  slug: string;
  name: string;
  prefix: string;
  color: string;
};

/**
 * 首页频道横栏：单行横向滚动。
 *
 * 不换行的原因：频道有 16 个，窄屏换行会把首屏往下推 3–4 行；单行 + 左右箭头/渐隐
 * 既保持信息密度，又让「右边还有频道」这件事可见——只靠横向滚动条不行，Windows
 * 11 / Chrome 默认是覆盖式滚动条，不滚动时看不见。
 *
 * 箭头与渐隐只在对应方向确实还有内容时出现：滚动位置 + ResizeObserver 共同判定，
 * 避免宽屏（全部放得下）或已滚到尽头时还显示误导性的提示。
 */
export default function ChannelBar({ channels }: { channels: ChannelBarItem[] }) {
  const ref = useRef<HTMLElement | null>(null);
  const [canLeft, setCanLeft] = useState(false);
  const [canRight, setCanRight] = useState(false);

  const sync = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    setCanLeft(el.scrollLeft > 2);
    setCanRight(el.scrollLeft + el.clientWidth < el.scrollWidth - 2);
  }, []);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    sync();
    el.addEventListener("scroll", sync, { passive: true });
    window.addEventListener("resize", sync);
    // 字体加载/容器宽度变化都会改变 scrollWidth，ResizeObserver 一并兜住
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(sync);
    ro?.observe(el);
    return () => {
      el.removeEventListener("scroll", sync);
      window.removeEventListener("resize", sync);
      ro?.disconnect();
    };
  }, [sync]);

  const nudge = (dir: -1 | 1) => {
    const el = ref.current;
    if (!el) return;
    el.scrollBy({
      left: dir * Math.max(160, Math.round(el.clientWidth * 0.7)),
      behavior: "smooth",
    });
  };

  return (
    <div
      className="chan-scroll"
      data-can-left={canLeft ? "1" : "0"}
      data-can-right={canRight ? "1" : "0"}
    >
      <nav className="chan-bar" aria-label="频道" ref={ref}>
        {channels.map((c) => (
          <Link key={c.slug} className="chan" href={`/c/${c.slug}`}>
            <b style={{ color: safeColor(c.color) }}>{c.prefix}</b>
            {c.name}
          </Link>
        ))}
      </nav>
      {canLeft ? (
        <button
          type="button"
          className="chan-nav left"
          aria-label="向左滚动频道"
          onClick={() => nudge(-1)}
        >
          ‹
        </button>
      ) : null}
      {canRight ? (
        <button
          type="button"
          className="chan-nav right"
          aria-label="向右滚动频道"
          onClick={() => nudge(1)}
        >
          ›
        </button>
      ) : null}
    </div>
  );
}
