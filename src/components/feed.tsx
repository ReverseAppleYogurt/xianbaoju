"use client";

import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { parseStamp, relativeTime, shortStamp } from "@/lib/format";
import { plainText } from "@/lib/html";
// 高亮词表改走轻量实现，避免把服务端的 fts（bm25 / 索引）打进客户端包
import { thumbSrc } from "@/lib/thumb";
import { extractTerms } from "@/lib/terms";
import type { FeedPost } from "@/lib/types";
import { IconComment, IconCopy, IconExternal, IconFolder } from "./icons";
import Highlight from "./highlight";

const READ_KEY = "zh_read_ids";
/** 超过 90 天的线报：券大多已失效，列表里挂个提示标签 */
const STALE_MS = 90 * 24 * 60 * 60 * 1000;

function loadRead(): number[] {
  try {
    const raw = localStorage.getItem(READ_KEY);
    const arr = raw ? JSON.parse(raw) : [];
    return Array.isArray(arr) ? arr.slice(-600) : [];
  } catch {
    return [];
  }
}

export default function Feed({
  items: initialItems,
  total,
  pageSize,
  channel,
  page,
  keyword,
  ad,
  liveEnabled = true,
  thumbnails = true,
}: {
  items: FeedPost[];
  total: number;
  pageSize: number;
  channel?: string;
  page: number;
  keyword?: string;
  ad?: { title: string; description: string; url: string; position: number };
  /** 默认开启 SSE（频道/搜索页）；首页显式关闭以保持纯 SSR 首屏 */
  liveEnabled?: boolean;
  /** 首页关掉缩略图，保持「一行一条、零图」；频道/搜索页仍保留 */
  thumbnails?: boolean;
}) {
  const [items, setItems] = useState<FeedPost[]>(initialItems);
  const [read, setRead] = useState<Set<number>>(new Set());
  const [now, setNow] = useState(0);
  const [toast, setToast] = useState<string | null>(null);
  const [pill, setPill] = useState(0);
  const [menu, setMenu] = useState<{ x: number; y: number; post: FeedPost } | null>(null);
  // 搜索页传 keyword（"empty" 表示空搜索），据此高亮命中词
  const terms = useMemo(
    () => (keyword && keyword !== "empty" ? extractTerms(keyword) : []),
    [keyword]
  );
  const [tip, setTip] = useState<{ x: number; y: number; text: string } | null>(null);
  /**
   * plainText 结果缓存：只在 items 变化时重算一次。
   * 放在 useMemo 而不是 ref 里，是因为渲染期读 ref 会被 react-hooks 的 compiler 规则拦下。
   */
  const tipTexts = useMemo(() => {
    const map = new Map<number, string>();
    for (const p of items) map.set(p.id, plainText(p.content, 300));
    return map;
  }, [items]);

  const itemsRef = useRef(items);
  useEffect(() => {
    itemsRef.current = items;
  }, [items]);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pillTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  /* ---------- 浮层性能：内容按 id 走缓存、位置按帧合并 ---------- */
  /** 当前悬停的 post id：只有 id 变化才换浮层文案 */
  const hoverId = useRef<number | null>(null);
  /** 当前浮层文案（换 id 时才刷新） */
  const tipText = useRef("");
  /** 待提交的位置 */
  const tipPoint = useRef<{ x: number; y: number } | null>(null);
  const tipRaf = useRef<number | null>(null);
  /** 长按 500ms 唤起右键菜单（移动端没有右键） */
  const pressTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pressOrigin = useRef<{ x: number; y: number } | null>(null);
  /** 长按触发时刻：用来抑制紧随其后的 click（否则菜单会被 document 的 click 立刻关掉） */
  const longPressAt = useRef(0);

  const showToast = useCallback((text: string) => {
    setToast(text);
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(null), 2200);
  }, []);

  /* ---------- 已读状态（本地 + 登录后服务端同步） ---------- */
  const pendingRead = useRef<Set<number>>(new Set());
  const syncTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const queueSync = useCallback((id: number) => {
    pendingRead.current.add(id);
    if (syncTimer.current) return;
    syncTimer.current = setTimeout(async () => {
      const ids = Array.from(pendingRead.current);
      pendingRead.current.clear();
      syncTimer.current = null;
      try {
        await fetch("/api/read", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ids }),
        });
      } catch {
        /* 未登录或网络失败，忽略 */
      }
    }, 1500);
  }, []);

  useEffect(() => {
    // 挂载后再合并本地/服务端已读，避免 SSR 水合不一致
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setRead(new Set(loadRead()));
    fetch("/api/read", { cache: "no-store" })
      .then((r) => r.json())
      .then((data: { ids?: number[] }) => {
        if (Array.isArray(data.ids) && data.ids.length) {
          setRead((prev) => new Set([...prev, ...data.ids!]));
        }
      })
      .catch(() => undefined);
  }, []);

  const markRead = useCallback(
    (id: number) => {
      queueSync(id);
      setRead((prev) => {
        if (prev.has(id)) return prev;
        const next = new Set(prev);
        next.add(id);
        try {
          localStorage.setItem(READ_KEY, JSON.stringify(Array.from(next).slice(-600)));
        } catch {
          /* ignore quota */
        }
        return next;
      });
    },
    [queueSync]
  );

  /* ---------- 时间刷新 ---------- */
  useEffect(() => {
    // 客户端时钟，挂载后才有意义
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);

  /* ---------- SSE 实时增量 + 轮询降级 ---------- */
  useEffect(() => {
    if (!liveEnabled || page !== 1 || keyword) return;

    let es: EventSource | null = null;
    let poll: ReturnType<typeof setInterval> | null = null;
    let disposed = false;

    /**
     * 批量插入新线报。之前是「逐条 unshift + 无条件 setPill」，有三个毛病：
     * 1. 重复 id 虽然提前 return，pill 计数照样 +1 → 每 30 秒虚增一次「N 条新线报」
     * 2. 一批多条时逐条 unshift，批内顺序被反转（最新的沉到批底）
     * 3. 直接 slice(0, pageSize) 会把置顶帖挤出列表
     */
    const applyIncoming = (incoming: FeedPost[]) => {
      if (!incoming.length) return;

      const prev = itemsRef.current;
      const seen = new Set(prev.map((p) => p.id));
      const fresh = incoming.filter((p) => !seen.has(p.id));
      if (!fresh.length) return;

      fresh.sort((a, b) => (a.published_at < b.published_at ? 1 : -1));
      const merged = [...fresh, ...prev];
      const pinned = merged.filter((p) => p.is_pinned === 1);
      const normal = merged.filter((p) => p.is_pinned !== 1).slice(0, pageSize);
      const next = [...pinned, ...normal];

      itemsRef.current = next;
      setItems(next);

      setPill((n) => n + fresh.length);
      if (pillTimer.current) clearTimeout(pillTimer.current);
      pillTimer.current = setTimeout(() => setPill(0), 8000);
    };

    const startPolling = () => {
      if (poll || disposed) return;
      poll = setInterval(async () => {
        try {
          const since = itemsRef.current[0]?.id ?? 0;
          const res = await fetch(
            `/api/feed?since=${since}${channel ? `&channel=${channel}` : ""}`,
            { cache: "no-store" }
          );
          const data = (await res.json()) as { items: FeedPost[] };
          applyIncoming(data.items ?? []);
        } catch {
          /* 网络抖动忽略 */
        }
      }, 30_000);
    };

    try {
      es = new EventSource(
        `/api/feed/stream${channel ? `?channel=${encodeURIComponent(channel)}` : ""}`
      );
      es.addEventListener("post", (event) => {
        try {
          applyIncoming([JSON.parse((event as MessageEvent).data) as FeedPost]);
        } catch {
          /* ignore */
        }
      });
      es.onerror = () => {
        es?.close();
        es = null;
        startPolling();
      };
    } catch {
      startPolling();
    }

    return () => {
      disposed = true;
      es?.close();
      if (poll) clearInterval(poll);
    };
  }, [channel, keyword, liveEnabled, page, pageSize]);

  /* ---------- 浮层预览（逐像素 setState 会整树重渲染：位置合并到 rAF，文案只在换条目时更新） ---------- */
  const onMouseMove = (e: React.MouseEvent<HTMLUListElement>) => {
    if (typeof window !== "undefined" && window.matchMedia("(hover: none)").matches) return;
    const el = (e.target as HTMLElement).closest<HTMLElement>("li[data-tooltip]");
    if (!el) {
      hoverId.current = null;
      tipPoint.current = null;
      if (tip) setTip(null);
      return;
    }
    const id = Number(el.dataset.id);
    if (hoverId.current !== id) {
      // 换条目才取文案（dataset 里是渲染时经 tooltipOf 缓存的 plainText 结果）
      hoverId.current = id;
      tipText.current = el.dataset.tooltip || "";
    }
    if (!tipText.current) return;
    tipPoint.current = {
      x: Math.min(e.clientX + 14, window.innerWidth - 430),
      y: Math.min(e.clientY + 16, window.innerHeight - 220),
    };
    if (tipRaf.current !== null) return; // 一帧只提交一次
    tipRaf.current = requestAnimationFrame(() => {
      tipRaf.current = null;
      const point = tipPoint.current;
      if (!point || hoverId.current === null) return;
      setTip({ x: point.x, y: point.y, text: tipText.current });
    });
  };

  const resetTip = useCallback(() => {
    hoverId.current = null;
    tipPoint.current = null;
    setTip(null);
  }, []);

  /* ---------- 右键菜单 ---------- */
  const onContextMenu = (e: React.MouseEvent<HTMLUListElement>) => {
    const li = (e.target as HTMLElement).closest<HTMLElement>("li[data-id]");
    if (!li) return;
    const post = itemsRef.current.find((p) => p.id === Number(li.dataset.id));
    if (!post) return;
    e.preventDefault();
    setMenu({ x: e.clientX, y: e.clientY, post });
  };

  /* ---------- 长按 500ms 唤起同一个菜单（手机上既没有 hover 也没有右键） ---------- */
  const clearPress = useCallback(() => {
    if (pressTimer.current) {
      clearTimeout(pressTimer.current);
      pressTimer.current = null;
    }
    pressOrigin.current = null;
  }, []);

  const onTouchStart = (e: React.TouchEvent<HTMLUListElement>) => {
    clearPress();
    const li = (e.target as HTMLElement).closest<HTMLElement>("li[data-id]");
    if (!li) return;
    const post = itemsRef.current.find((p) => p.id === Number(li.dataset.id));
    if (!post) return;
    const touch = e.touches[0];
    if (!touch) return;
    const { clientX: x, clientY: y } = touch;
    pressOrigin.current = { x, y };
    pressTimer.current = setTimeout(() => {
      pressTimer.current = null;
      pressOrigin.current = null;
      longPressAt.current = Date.now();
      hoverId.current = null;
      tipPoint.current = null;
      setTip(null);
      // 坐标夹取复用菜单渲染里的 innerWidth - 190 逻辑
      setMenu({ x, y, post });
    }, 500);
  };

  const onTouchMove = (e: React.TouchEvent<HTMLUListElement>) => {
    const origin = pressOrigin.current;
    if (!origin) return;
    const touch = e.touches[0];
    if (!touch) return;
    // 手指移动超过 10px 视为滚动列表，取消长按
    if (Math.abs(touch.clientX - origin.x) > 10 || Math.abs(touch.clientY - origin.y) > 10) {
      clearPress();
    }
  };

  const onTouchEnd = (e: React.TouchEvent<HTMLUListElement>) => {
    clearPress();
    // 长按松手：挡住 touchend 之后补发的 click（否则链接直接跳走）
    if (longPressAt.current && Date.now() - longPressAt.current < 700) e.preventDefault();
  };

  /** 长按松手后浏览器还会补发 click：吃掉它，否则链接会跳走 */
  const onClickCapture = (e: React.MouseEvent<HTMLUListElement>) => {
    if (!longPressAt.current) return;
    if (Date.now() - longPressAt.current > 700) {
      longPressAt.current = 0;
      return;
    }
    e.preventDefault();
    e.stopPropagation();
  };

  useEffect(() => {
    if (!menu) return;
    const close = () => {
      // 长按唤起菜单的那次 click 在 700ms 内到达，别把它当成「点外面」
      if (Date.now() - longPressAt.current < 700) return;
      setMenu(null);
    };
    document.addEventListener("click", close);
    window.addEventListener("scroll", close, { passive: true });
    return () => {
      document.removeEventListener("click", close);
      window.removeEventListener("scroll", close);
    };
  }, [menu]);

  // 卸载时释放 pending 的 rAF 与长按定时器
  useEffect(() => {
    return () => {
      if (tipRaf.current !== null) cancelAnimationFrame(tipRaf.current);
      if (pressTimer.current) clearTimeout(pressTimer.current);
    };
  }, []);

  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
    }
    showToast("已复制");
  };

  return (
    <>
      <div className="list-toolbar">
        <span>共 {total} 条</span>
        <span className="grow" />
      </div>

      <ul
        className="list"
        onMouseMove={onMouseMove}
        onMouseLeave={resetTip}
        onContextMenu={onContextMenu}
        onTouchStart={onTouchStart}
        onTouchMove={onTouchMove}
        onTouchEnd={onTouchEnd}
        onTouchCancel={clearPress}
        onClickCapture={onClickCapture}
      >
        {items.map((p, index) => {
          const time = now ? relativeTime(p.published_at) : shortStamp(p.published_at);
          // 水合后才判断过期（now === 0 时 SSR 与客户端一致）
          const stale = now > 0 && now - parseStamp(p.published_at).getTime() > STALE_MS;
          return (
            <Fragment key={p.id}>
              <li
                data-id={p.id}
                data-tooltip={tipTexts.get(p.id) ?? ""}
                className={read.has(p.id) ? "visited" : undefined}
              >
                <Link
                  href={`/p/${p.id}`}
                  target="_blank"
                  rel="noopener"
                  onClick={() => markRead(p.id)}
                >
                  {thumbnails && p.image ? (
                    // 只取一个固定尺寸：next/image 的 16 个 srcset 候选项会把长 URL 重抄 16 遍，
                    // 实测占首页 HTML 37%。详见 lib/thumb.ts
                    // eslint-disable-next-line @next/next/no-img-element
                    <img
                      className="item-thumb"
                      src={thumbSrc(p.image)}
                      alt=""
                      width={40}
                      height={40}
                      loading="lazy"
                      decoding="async"
                      referrerPolicy="no-referrer"
                      onError={(e) => {
                        // 图床 404/防盗链很常见：失败时隐藏，别在列表里留破图图标
                        e.currentTarget.style.visibility = "hidden";
                      }}
                    />
                  ) : null}
                  <span className="item-title">
                    {p.is_pinned ? <i className="pinned-flag">置顶</i> : null}
                    {/* 前端只靠 color 给票戳描边上色，底色留白，统一成手盖印 */}
                    <b className="prefix" style={{ color: p.channel_color }}>
                      {p.channel_prefix}
                    </b>
                    <Highlight text={p.title} terms={terms} />
                  </span>
                  {stale ? <span className="item-stale">已失效</span> : null}
                  {p.price ? (
                    <span className="item-price">
                      <i>¥</i>
                      {p.price}
                    </span>
                  ) : null}
                  <div className="item-meta">
                    <time dateTime={p.published_at} suppressHydrationWarning>
                      {time}
                    </time>
                    <span className="meta-icon">
                      <IconComment />
                      {p.comment_count}
                    </span>
                    {p.platform ? (
                      <span className="platform">
                        <IconFolder />
                        {p.platform}
                      </span>
                    ) : null}
                  </div>
                </Link>
              </li>
              {ad && index === Math.max(0, ad.position - 1) ? (
                <li>
                  <a
                    href={ad.url}
                    target="_blank"
                    rel="nofollow noopener sponsored"
                    title={ad.description}
                  >
                    <span className="item-title">
                      <i className="pinned-flag ad-flag">推广</i>
                      <b className="prefix" style={{ color: "var(--faded)" }}>
                        荐
                      </b>
                      {ad.title}
                    </span>
                    <div className="item-meta">
                      <span>广告</span>
                    </div>
                  </a>
                </li>
              ) : null}
            </Fragment>
          );
        })}
      </ul>

      {items.length === 0 && (
        <div className="empty">
          没有找到相关线报，换个关键词试试，或者
          <Link href="/" style={{ color: "var(--color-primary)" }}>
            回到全部线报
          </Link>
          。
        </div>
      )}

      {pill > 0 && (
        <button
          type="button"
          className="new-pill"
          onClick={() => {
            window.scrollTo({ top: 0, behavior: "smooth" });
            setPill(0);
          }}
        >
          ↑ {pill} 条新线报
        </button>
      )}

      {toast && <div className="toast">{toast}</div>}

      {tip && (
        <div className="tooltip" style={{ position: "fixed", left: tip.x, top: tip.y }}>
          {tip.text}
        </div>
      )}

      {menu && (
        <div
          className="contextmenu"
          style={{
            position: "fixed",
            left: Math.min(menu.x, (typeof window !== "undefined" ? window.innerWidth : 800) - 190),
            top: Math.min(menu.y, (typeof window !== "undefined" ? window.innerHeight : 600) - 190),
          }}
          onClick={(e) => e.stopPropagation()}
        >
          <button type="button" onClick={() => copy(menu.post.title)}>
            <IconCopy /> 复制标题
          </button>
          <button type="button" onClick={() => copy(`${window.location.origin}/p/${menu.post.id}`)}>
            <IconExternal /> 复制站内链接
          </button>
          <button
            type="button"
            onClick={() => {
              markRead(menu.post.id);
              showToast("已标记为已读");
              setMenu(null);
            }}
          >
            <IconComment /> 标记已读
          </button>
          <button
            type="button"
            onClick={() => {
              setItems((prev) => prev.filter((p) => p.id !== menu.post.id));
              setMenu(null);
              showToast("已从当前列表移除");
            }}
          >
            不再显示这条
          </button>
        </div>
      )}
    </>
  );
}
