"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { loadStars, STAR_EVENT } from "@/components/star-button";

type StarredPost = { id: number; title: string; channelSlug: string };

/**
 * 游客「感兴趣」清单：只从 localStorage 读 id，经只读接口解析标题，刷新不丢。
 * 与登录用户的 /favorites 分工：这里跨设备不同步，但不需要账号。
 */
export default function InterestPage() {
  const [items, setItems] = useState<StarredPost[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    const ids = loadStars().reverse(); // 最近标记的排前面
    if (!ids.length) {
      setItems([]);
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const res = await fetch("/api/starred", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ids }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as { ok?: boolean; items?: StarredPost[] };
      setItems(Array.isArray(data.items) ? data.items : []);
      setError("");
    } catch {
      setError("加载失败，请稍后重试。");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    queueMicrotask(() => void load());
    const refresh = () => void load();
    window.addEventListener(STAR_EVENT, refresh);
    window.addEventListener("storage", refresh);
    return () => {
      window.removeEventListener(STAR_EVENT, refresh);
      window.removeEventListener("storage", refresh);
    };
  }, [load]);

  return (
    <>
      <h1 className="sr-only">感兴趣</h1>
      <div className="section-title" style={{ marginTop: 0 }}>
        感兴趣
        <span className="dim" style={{ fontSize: 12, letterSpacing: 0 }}>
          本机保存 · 最多 100 条 · 不跨设备
        </span>
      </div>

      <div className="notice" style={{ marginBottom: 14 }}>
        点击线报列表里的 ☆ 即可标记。数据只存在这台设备的浏览器里；想跨设备同步请用
        <Link href="/login?next=/favorites" style={{ color: "var(--color-primary)" }}>
          登录后收藏
        </Link>
        。
      </div>

      {error ? <div className="empty">{error}</div> : null}
      {loading ? <div className="empty">正在读取本机标记…</div> : null}
      {!loading && !error && items.length === 0 ? (
        <div className="empty">
          还没有标记感兴趣的线报。
          <Link href="/" style={{ color: "var(--color-primary)" }}>
            去线报流逛逛
          </Link>
        </div>
      ) : null}

      <ul className="list">
        {items.map((p) => (
          <li key={p.id}>
            <Link href={`/p/${p.id}`}>
              <span className="item-title">
                <b className="prefix">#{p.id}</b>
                {p.title}
              </span>
              {p.channelSlug ? (
                <div className="item-meta">
                  <span className="platform">{p.channelSlug}</span>
                </div>
              ) : null}
            </Link>
          </li>
        ))}
      </ul>
    </>
  );
}
