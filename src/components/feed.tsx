"use client";

import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { parseStamp, relativeTime, shortStamp } from "@/lib/format";
import { plainText } from "@/lib/html";
import { safeColor, safeExternalHref } from "@/lib/safe-url";
// 高亮词表改走轻量实现，避免把服务端的 fts（bm25 / 索引）打进客户端包
import { extractTerms } from "@/lib/terms";
import { mergeFeedItems } from "@/lib/feed-merge";
import { detectDisplayDuplicates } from "@/lib/dedupe-display";
import { describeInvalidReason, isPostInvalid } from "@/lib/post-validity-display";
import type { FeedPost } from "@/lib/types";
import { IconComment, IconCopy, IconExternal, IconFolder } from "./icons";
import Highlight from "./highlight";

const READ_KEY = "zh_read_ids";
/** 超过 90 天的线报：券大多已失效，列表里挂个提示标签 */
const STALE_MS = 90 * 24 * 60 * 60 * 1000;
/** SSE 为主、轮询兜底：SSE 断线重连期间按 POLL_MS 轮询补齐，onopen 后停掉轮询 */
const POLL_MS = 10_000;
/** SSE 断线退避重连：5s 起步、指数退避、60s 封顶；避免限流/抖动后实时通道永久降级为纯轮询 */
const SSE_RETRY_BASE_MS = 5_000;
const SSE_RETRY_MAX_MS = 60_000;

/** 见过的最大帖子 id：轮询游标不能用列表首位 id（首位可能是置顶老帖或可转链旧帖） */
function maxPostId(items: FeedPost[]): number {
  let max = 0;
  for (const p of items) {
    if (p.id > max) max = p.id;
  }
  return max;
}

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
  hideDuplicates = false,
}: {
  items: FeedPost[];
  total: number;
  pageSize: number;
  channel?: string;
  page: number;
  keyword?: string;
  ad?: { title: string; description: string; url: string; position: number };
  /** 默认开启 SSE；首页同样开启，首屏仍由 SSR 直出，之后实时追加新帖 */
  liveEnabled?: boolean;
  /** 隐藏疑似重复的普通帖（置顶帖始终保留）；仅在水合后生效 */
  hideDuplicates?: boolean;
}) {
  const [items, setItems] = useState<FeedPost[]>(initialItems);
  const [read, setRead] = useState<Set<number>>(new Set());
  const [now, setNow] = useState(0);
  const [toast, setToast] = useState<string | null>(null);
  const [pill, setPill] = useState(0);
  const [menu, setMenu] = useState<{ x: number; y: number; post: FeedPost } | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuTriggerRef = useRef<HTMLButtonElement | null>(null);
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

  /** 疑似重复映射：只在客户端水合后计算，避免 SSR 与首帧不一致 */
  const duplicates = useMemo<ReturnType<typeof detectDisplayDuplicates>>(
    () => (now > 0 ? detectDisplayDuplicates(items) : new Map()),
    [items, now]
  );
  /**
   * 隐藏疑似重复时每组只保留 1 条代表帖：按当前 items 顺序遍历，首次遇到的组内成员当选代表，
   * 同组后续成员进 hiddenIds；置顶帖始终保留（也不会作为 peer 被隐藏）。
   * items 状态仍参与 mergeFeedItems，排序与置顶不受影响；now > 0 门控保证 SSR 水合一致。
   */
  const hiddenIds = useMemo<Set<number>>(() => {
    if (!hideDuplicates || now <= 0 || duplicates.size === 0) return new Set();
    // 把 duplicates 里的 peer 关系合并成疑似重复组（连通分量）
    const parent = new Map<number, number>();
    const find = (id: number): number => {
      let root = id;
      while (parent.has(root) && parent.get(root) !== root) root = parent.get(root)!;
      let cur = id;
      while (parent.has(cur) && parent.get(cur) !== cur) {
        const next = parent.get(cur)!;
        parent.set(cur, root);
        cur = next;
      }
      return root;
    };
    const union = (a: number, b: number) => {
      const ra = find(a);
      const rb = find(b);
      if (ra !== rb) parent.set(ra, rb);
    };
    for (const [id, { peers }] of duplicates) {
      if (!parent.has(id)) parent.set(id, id);
      for (const peer of peers) {
        if (!parent.has(peer.id)) parent.set(peer.id, peer.id);
        union(id, peer.id);
      }
    }
    const representatives = new Set<number>();
    const hidden = new Set<number>();
    for (const p of items) {
      const root = find(p.id);
      if (representatives.has(root)) {
        if (p.is_pinned !== 1) hidden.add(p.id);
      } else {
        representatives.add(root);
      }
    }
    return hidden;
  }, [hideDuplicates, items, duplicates, now]);
  const visibleItems = useMemo(
    () => (hideDuplicates ? items.filter((p) => !hiddenIds.has(p.id)) : items),
    [hideDuplicates, items, hiddenIds]
  );

  const itemsRef = useRef(items);
  useEffect(() => {
    itemsRef.current = items;
  }, [items]);
  /**
   * 轮询游标：记住已见过的最大 id。父级按路由语义给 <Feed> 设 key，
   * 频道/搜索/页码/筛选变化时组件重建，这里随之按新的 initialItems 重新初始化。
   */
  const maxIdRef = useRef(maxPostId(initialItems));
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
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let retryDelay = SSE_RETRY_BASE_MS;
    let disposed = false;

    /**
     * 批量插入新线报。之前是「逐条 unshift + 无条件 setPill」，有三个毛病：
     * 1. 重复 id 虽然提前 return，pill 计数照样 +1 → 每 30 秒虚增一次「N 条新线报」
     * 2. 一批多条时逐条 unshift，批内顺序被反转（最新的沉到批底）
     * 3. 直接 slice(0, pageSize) 会把置顶帖挤出列表
     */
    const applyIncoming = (incoming: FeedPost[]) => {
      if (!incoming.length) return;

      // 游标只前进不后退：即使这批新帖因排序被挤出可见列表，后续轮询也不能重复拉取
      const maxIncoming = maxPostId(incoming);
      if (maxIncoming > maxIdRef.current) maxIdRef.current = maxIncoming;

      const prev = itemsRef.current;
      const seen = new Set(prev.map((p) => p.id));
      const fresh = incoming.filter((p) => !seen.has(p.id));
      if (!fresh.length) return;

      const next = mergeFeedItems(prev, fresh, pageSize);

      itemsRef.current = next;
      setItems(next);

      // 只统计合并后仍留在可见列表里的新增 id：被 mergeFeedItems 按 pageSize 截掉的
      // 条目用户看不到，不能每轮都虚增「N 条新线报」
      const visible = new Set(next.map((p) => p.id));
      const visibleNew = fresh.filter((p) => visible.has(p.id)).length;
      if (!visibleNew) return;

      setPill((n) => n + visibleNew);
      if (pillTimer.current) clearTimeout(pillTimer.current);
      pillTimer.current = setTimeout(() => setPill(0), 8000);
    };

    /** 拉一次增量补齐空窗（SSE 就绪前由轮询周期性调用；onopen 后 SSE 实时推送接管） */
    const refresh = async () => {
      try {
        const since = maxIdRef.current;
        const res = await fetch(
          `/api/feed?since=${since}${channel ? `&channel=${encodeURIComponent(channel)}` : ""}`,
          {
            cache: "no-store",
          }
        );
        const data = (await res.json()) as { items: FeedPost[] };
        applyIncoming(data.items ?? []);
      } catch {
        /* 网络抖动忽略 */
      }
    };
    /** SSE 就绪前的增量兜底：断线/重连等待期按 POLL_MS 轮询，onopen 后由 stopPolling 收口 */
    const startPolling = () => {
      if (poll || disposed) return;
      void refresh();
      poll = setInterval(() => void refresh(), POLL_MS);
    };
    const stopPolling = () => {
      if (poll) {
        clearInterval(poll);
        poll = null;
      }
    };
    const startSse = () => {
      if (es || disposed) return;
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
        es.onopen = () => {
          // SSE 已就绪：停掉兜底轮询（事件实时推送），并重置退避步长
          retryDelay = SSE_RETRY_BASE_MS;
          stopPolling();
        };
        es.onerror = () => {
          es?.close();
          es = null;
          // 断线期间恢复轮询兜底，并按指数退避重连 SSE。
          // 旧行为只降级为纯轮询且不再重连，用户会一直感觉「半天不刷新」。
          startPolling();
          if (retryTimer || disposed) return;
          retryTimer = setTimeout(() => {
            retryTimer = null;
            if (!disposed && !es) startSse();
          }, retryDelay);
          retryDelay = Math.min(retryDelay * 2, SSE_RETRY_MAX_MS);
        };
      } catch {
        es = null;
      }
    };
    /** 页签不可见时停掉轮询、SSE 与重连计划（复用唯一的断开路径，回来时按需重建） */
    const stopLive = () => {
      es?.close();
      es = null;
      stopPolling();
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
    };
    const onVisibility = () => {
      if (document.hidden) {
        stopLive();
        return;
      }
      // 回到可见：立即补一次增量，再重建 SSE；轮询只兜底到 onopen，不常驻
      startSse();
      if (!es) startPolling();
    };

    startSse();
    startPolling();
    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      disposed = true;
      document.removeEventListener("visibilitychange", onVisibility);
      es?.close();
      stopPolling();
      if (retryTimer) clearTimeout(retryTimer);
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
    // 右键不是从「更多操作」按钮触发，清掉旧 trigger 避免关闭时焦点归到上一次的按钮
    menuTriggerRef.current = null;
    setMenu({ x: e.clientX, y: e.clientY, post });
  };

  /** 键盘用户从「更多操作」按钮打开同一菜单（右键/长按对键盘不可用） */
  const openMenuFromKeyboard = (e: React.MouseEvent<HTMLButtonElement>, post: FeedPost) => {
    const rect = e.currentTarget.getBoundingClientRect();
    setMenu({ x: rect.left, y: rect.bottom + 4, post });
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
      menuTriggerRef.current = null; // 长按同右键，不归位到上一次的按钮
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

  const menuPostId = menu?.post.id ?? null;
  useEffect(() => {
    if (menuPostId === null) return;
    // 打开时把焦点移入菜单首个按钮，关闭后归还触发按钮
    menuRef.current?.querySelector<HTMLButtonElement>("button")?.focus();
    return () => {
      menuTriggerRef.current?.focus();
    };
  }, [menuPostId]);

  useEffect(() => {
    if (!menu) return;
    const close = () => {
      // 长按唤起菜单的那次 click 在 700ms 内到达，别把它当成「点外面」
      if (Date.now() - longPressAt.current < 700) return;
      setMenu(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setMenu(null);
        return;
      }
      if (e.key === "Tab" && menuRef.current?.contains(document.activeElement)) {
        // Tab 离开菜单时关闭，避免菜单与背后内容同时可聚焦
        queueMicrotask(() => {
          if (!menuRef.current?.contains(document.activeElement)) setMenu(null);
        });
      }
    };
    document.addEventListener("click", close);
    document.addEventListener("keydown", onKey);
    window.addEventListener("scroll", close, { passive: true });
    return () => {
      document.removeEventListener("click", close);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("scroll", close);
    };
  }, [menu]);

  // 卸载时释放 pending 的 rAF、长按定时器与 toast/pill/已读同步定时器
  useEffect(() => {
    return () => {
      if (tipRaf.current !== null) cancelAnimationFrame(tipRaf.current);
      if (pressTimer.current) clearTimeout(pressTimer.current);
      if (toastTimer.current) clearTimeout(toastTimer.current);
      if (pillTimer.current) clearTimeout(pillTimer.current);
      if (syncTimer.current) clearTimeout(syncTimer.current);
      toastTimer.current = null;
      pillTimer.current = null;
      syncTimer.current = null;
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
        {visibleItems.map((p, index) => {
          const time = now ? relativeTime(p.published_at) : shortStamp(p.published_at);
          // 水合后才判断失效（now === 0 时 SSR 与客户端一致）：
          // 数据库真实失效信号优先，退化到 90 天基础线报启发式
          const invalidReason = now > 0 ? describeInvalidReason(p) : "";
          const stale =
            now > 0 && (isPostInvalid(p) || now - parseStamp(p.published_at).getTime() > STALE_MS);
          const dup = duplicates.get(p.id);
          return (
            <Fragment key={p.id}>
              <li
                data-id={p.id}
                data-tooltip={tipTexts.get(p.id) ?? ""}
                className={read.has(p.id) ? "visited" : undefined}
                // 主链接与 .item-meta 同排但不嵌套 <a>：频道名可独立链到 /c/{slug}
                style={{ display: "flex", flexWrap: "wrap", alignItems: "center" }}
              >
                <Link
                  href={`/p/${p.id}`}
                  onClick={() => markRead(p.id)}
                  style={{ flex: "1 1 0", minWidth: 0 }}
                >
                  {/* 列表一律零图：缩略图要么走 optimizer 生成响应式候选（HTML 翻倍），
                      要么直连第三方图床（首屏多 N 次跨域请求 + 防盗链破图）。
                      二者都不值 40px 的信息量，图片只在详情页图集展示。 */}
                  <span className="item-title">
                    {p.is_pinned ? <i className="pinned-flag">置顶</i> : null}
                    {/* 前端只靠 color 给票戳描边上色，底色留白，统一成手盖印 */}
                    <b
                      className="prefix"
                      style={{ color: safeColor(p.channel_color) }}
                      title={p.channel_name}
                    >
                      {p.channel_prefix}
                    </b>
                    <Highlight text={p.title} terms={terms} />
                  </span>
                  {stale ? (
                    <span className="item-stale" title={invalidReason || "超过 90 天的基础线报"}>
                      已失效
                    </span>
                  ) : null}
                  {dup && dup.peers.length > 0 ? (
                    <span
                      className="item-stale"
                      title={`疑似重复：${dup.peers[0].title}（相似 ${Math.round(dup.score * 100)}%）`}
                    >
                      疑似重复
                    </span>
                  ) : null}
                  {p.price ? (
                    <span className="item-price">
                      <i>¥</i>
                      {p.price}
                    </span>
                  ) : null}
                </Link>
                <div className="item-meta" style={{ paddingRight: 12 }}>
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
                  {p.channel_name ? (
                    p.channel_slug ? (
                      <Link
                        href={`/c/${p.channel_slug}`}
                        className="source-name"
                        style={{ fontSize: 11, opacity: 0.75, textDecoration: "none" }}
                        title={p.channel_name}
                      >
                        {p.channel_name}
                      </Link>
                    ) : (
                      <span
                        className="source-name"
                        style={{ fontSize: 11, opacity: 0.75 }}
                        title={p.channel_name}
                      >
                        {p.channel_name}
                      </span>
                    )
                  ) : null}
                </div>
                <div
                  style={{
                    display: "flex",
                    justifyContent: "flex-end",
                    padding: "0 8px 4px",
                    flex: "0 0 100%",
                  }}
                >
                  <button
                    type="button"
                    aria-label={`更多操作：${p.title.slice(0, 40)}`}
                    aria-haspopup="menu"
                    onClick={(e) => {
                      menuTriggerRef.current = e.currentTarget;
                      openMenuFromKeyboard(e, p);
                    }}
                    style={{
                      background: "none",
                      border: 0,
                      cursor: "pointer",
                      padding: "0 4px",
                      fontSize: 13,
                      lineHeight: 1,
                    }}
                  >
                    ⋯
                  </button>
                </div>
              </li>
              {ad && index === Math.max(0, ad.position - 1) ? (
                <li>
                  <a
                    href={safeExternalHref(ad.url) ?? "#"}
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

      {visibleItems.length === 0 && (
        <div className="empty">
          {keyword && keyword !== "empty"
            ? "没有找到相关线报，换个关键词试试，或者"
            : "这里暂时还没有线报，"}
          <Link href="/" style={{ color: "var(--color-primary)" }}>
            回到全部线报
          </Link>
          。
        </div>
      )}

      {/* 统计条放在列表末尾：顶部让位给频道横栏与首条线报，信息密度不变 */}
      <div className="list-toolbar">
        <span>共 {total} 条</span>
        <span className="grow" />
      </div>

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
          ref={menuRef}
          className="contextmenu"
          role="menu"
          aria-label="线报操作"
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
            onClick={async () => {
              const url = `${window.location.origin}/p/${menu.post.id}`;
              const share = navigator.share;
              if (share) {
                try {
                  await share.call(navigator, { title: menu.post.title, url });
                } catch (err) {
                  // 用户取消系统分享面板，静默关闭
                  if ((err as { name?: string })?.name !== "AbortError") {
                    await copy(url);
                    showToast("已复制，去粘贴分享");
                  }
                }
              } else {
                await copy(url);
                showToast("已复制，去粘贴分享");
              }
              setMenu(null);
            }}
          >
            <IconExternal /> 分享这条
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
