"use client";

import { useCallback, useEffect, useState } from "react";

/**
 * 「感兴趣 / 稍后看」标记：纯浏览器 localStorage，不依赖登录。
 *
 * 与服务端收藏的分工：
 * - 服务端收藏（/favorites）需要登录，跨设备同步，适合正式收藏；
 * - 这里的标记给游客用，刷新/关页后不丢，解决「看到好价刷新就找不到」。
 * 只存 post id（数字），不存标题/链接/价格，避免把第三方内容复制进浏览器存储。
 */
export const STAR_KEY = "zh_star_ids";
export const STAR_EVENT = "zh:star-changed";
// 与 /api/starred 及 getPostsByIds 的 100 条上限一致：存更多也展示不出来，只会误导用户
const MAX_STARS = 100;

export function loadStars(): number[] {
  try {
    const raw = localStorage.getItem(STAR_KEY);
    const arr: unknown = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(arr)) return [];
    return Array.from(
      new Set(arr.filter((n): n is number => Number.isInteger(n) && n > 0).map(Number))
    ).slice(-MAX_STARS);
  } catch {
    return [];
  }
}

function saveStars(ids: number[]): boolean {
  try {
    localStorage.setItem(STAR_KEY, JSON.stringify(ids.slice(-MAX_STARS)));
    window.dispatchEvent(new CustomEvent(STAR_EVENT, { detail: ids.length }));
    return true;
  } catch {
    return false;
  }
}

export default function StarButton({
  postId,
  compact = false,
}: {
  postId: number;
  /** 列表里用星形图标，详情页用文字按钮 */
  compact?: boolean;
}) {
  const [starred, setStarred] = useState(false);
  const [tip, setTip] = useState("标记感兴趣");

  useEffect(() => {
    // 延后到 microtask：react-hooks/set-state-in-effect 禁止在 effect 体内同步 setState，
    // localStorage 读取也不该阻塞首帧水合。
    queueMicrotask(() => {
      try {
        setStarred(loadStars().includes(postId));
      } catch {
        /* localStorage 不可用时保持未标记 */
      }
    });
    const sync = () => setStarred(loadStars().includes(postId));
    window.addEventListener("storage", sync);
    window.addEventListener(STAR_EVENT, sync);
    return () => {
      window.removeEventListener("storage", sync);
      window.removeEventListener(STAR_EVENT, sync);
    };
  }, [postId]);

  const toggle = useCallback(
    (event: React.MouseEvent) => {
      event.preventDefault();
      event.stopPropagation();
      const ids = loadStars();
      const has = ids.includes(postId);
      const next = has ? ids.filter((id) => id !== postId) : [...ids, postId];
      if (!saveStars(next)) {
        setTip("浏览器存储不可用");
        return;
      }
      setStarred(!has);
      setTip(has ? "已取消标记" : "已标记，可在「感兴趣」查看");
      window.setTimeout(() => setTip("标记感兴趣"), 2200);
    },
    [postId]
  );

  if (compact) {
    return (
      <button
        type="button"
        className="star-compact"
        aria-label={starred ? "取消感兴趣" : "标记感兴趣"}
        aria-pressed={starred}
        title={tip}
        onClick={toggle}
        style={{
          border: 0,
          background: "transparent",
          cursor: "pointer",
          color: starred ? "var(--color-primary, #d45500)" : "var(--faded, #999)",
          fontSize: 15,
          lineHeight: 1,
          padding: "0 6px",
        }}
      >
        {starred ? "★" : "☆"}
      </button>
    );
  }

  return (
    <button
      className={`btn${starred ? " btn-brand" : " btn-ghost"}`}
      type="button"
      onClick={toggle}
      title={tip}
    >
      {starred ? "★ 已标记兴趣" : "☆ 标记兴趣"}
    </button>
  );
}
