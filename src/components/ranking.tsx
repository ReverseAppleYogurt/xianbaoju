"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import type { RankWindow } from "@/lib/types";
import { safeColor } from "@/lib/safe-url";

export type RankRow = {
  id: number;
  title: string;
  hot: number;
  window_clicks: number;
  window_clicks_clean: number;
  channel_prefix: string;
  channel_color: string;
  channel_name: string;
};

const TABS: { key: RankWindow; label: string }[] = [
  { key: "1h", label: "一小时排行" },
  { key: "3h", label: "三小时排行" },
  { key: "6h", label: "六小时排行" },
];

/** limit 只裁展示条数：频道页沿用原有 20 条，首页右栏传 10。 */
export default function Ranking({ initial, limit = 20 }: { initial: RankRow[]; limit?: number }) {
  const [tab, setTab] = useState<RankWindow>("1h");
  const [rows, setRows] = useState<RankRow[]>(initial);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  // 重试时递增：即使当前 tab 已在 cache 里被清掉，也能强制 effect 重新发起请求
  const [reloadToken, setReloadToken] = useState(0);
  const cache = useRef<Record<string, RankRow[]>>({ "1h": initial });

  useEffect(() => {
    if (cache.current[tab]) {
      setRows(cache.current[tab]);
      setError(false);
      setLoading(false);
      return;
    }
    let alive = true;
    setLoading(true);
    setError(false);
    fetch(`/api/rank?window=${tab}`, { cache: "no-store" })
      .then(async (r) => {
        // 非 2xx 不能当空排行：抛给 catch 显示错误态，且不写缓存
        if (!r.ok) throw new Error(`rank http ${r.status}`);
        return (await r.json()) as { items?: RankRow[] };
      })
      .then((data) => {
        if (!alive) return;
        // items 缺失/类型不对同样视为失败，绝不能用 [] 把错误缓存 1 小时
        if (!Array.isArray(data?.items)) throw new Error("rank payload missing items");
        cache.current[tab] = data.items;
        setRows(data.items);
        setError(false);
      })
      .catch(() => {
        if (!alive) return;
        // 失败不写 cache：保留错误态与重试按钮，稍后点击可重新拉取
        setError(true);
      })
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
  }, [tab, reloadToken]);

  const retry = () => {
    // 只清当前 tab 的缓存（含初始 1h），避免把错误结果或旧数据继续当命中
    delete cache.current[tab];
    setError(false);
    setReloadToken((n) => n + 1);
  };

  const visible = rows.slice(0, Math.max(0, limit));

  return (
    <section className="panel" aria-label="热门排行">
      <div className="panel-head">
        <span className="panel-title">热门排行</span>
        <div className="tabs">
          {TABS.map((t) => (
            <button
              key={t.key}
              type="button"
              className={`tab${tab === t.key ? " active" : ""}`}
              onClick={() => setTab(t.key)}
            >
              {t.label}
            </button>
          ))}
        </div>
        <Link href="/rank/1h" className="rank-all-link">
          完整排行 →
        </Link>
      </div>
      <ul className="rank-list" aria-busy={loading} style={{ opacity: loading ? 0.5 : 1 }}>
        {error && !loading ? (
          <li className="empty" role="alert">
            排行加载失败，
            <button
              type="button"
              className="btn btn-ghost"
              onClick={retry}
              style={{ marginLeft: 6, padding: "2px 8px", fontSize: 12 }}
            >
              重试
            </button>
          </li>
        ) : (
          <>
            {visible.map((row, index) => (
              <li key={row.id}>
                <Link href={`/p/${row.id}`} target="_blank" rel="noopener">
                  <span className={`rank-no${index < 3 ? ` r${index + 1}` : ""}`}>{index + 1}</span>
                  <b
                    className="prefix"
                    style={{ color: safeColor(row.channel_color), marginRight: 2 }}
                  >
                    {row.channel_prefix}
                  </b>
                  <span className="rank-title">{row.title}</span>
                  <span className="rank-hot">{row.window_clicks_clean} 点</span>
                </Link>
              </li>
            ))}
            {visible.length === 0 && <li className="empty">窗口内暂无数据</li>}
          </>
        )}
      </ul>
    </section>
  );
}
