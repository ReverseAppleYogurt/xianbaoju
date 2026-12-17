"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { IconSearch } from "./icons";

const MAX_ITEMS = 8;

/**
 * 顶栏搜索框 + 搜索建议。
 * - 输入 140ms 防抖，AbortController 取消上一次请求（快速输入不会串结果）
 * - ↑↓ 选择、Enter 进入、Esc 关闭，role=combobox/listbox 无障碍
 * - 表单仍然是 GET /search，JS 失效也能正常搜索
 */
export default function SearchBox() {
  // 顶栏在 layout 里、拿不到 searchParams，这里读 URL 上的 q 作为初始值；
  // 用 key 重建而不是 effect 同步，避免 effect 内 setState
  const params = useSearchParams();
  const q = params.get("q") ?? "";
  return <SearchBoxInput key={q} initial={q} />;
}

function SearchBoxInput({ initial }: { initial: string }) {
  const router = useRouter();
  const listId = useId();
  const wrapRef = useRef<HTMLDivElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  // 递增序号标记最新一次请求：失焦/改词/卸载后旧响应一律作废，不能回写建议列表
  const seqRef = useRef(0);
  // 焦点也必须用 ref 记录：onBlur 同步置 false，避免微任务里的迟到响应抢在重渲染之前回写
  const focusedRef = useRef(false);

  const [value, setValue] = useState(initial);
  const [items, setItems] = useState<string[]>([]);
  const [active, setActive] = useState(-1);
  const [open, setOpen] = useState(false);
  const [focused, setFocused] = useState(false);

  useEffect(() => {
    if (!focused) return;
    const q = value.trim();
    let ctrl: AbortController | null = null;
    const timer = setTimeout(async () => {
      abortRef.current?.abort();
      const controller = new AbortController();
      ctrl = controller;
      abortRef.current = controller;
      const seq = ++seqRef.current;
      // 响应返回时校验：请求未取消、仍是最新一次、输入框仍聚焦；任一不满足即丢弃
      const stale = () =>
        controller.signal.aborted || seq !== seqRef.current || !focusedRef.current;
      try {
        const res = await fetch(`/api/suggest?q=${encodeURIComponent(q)}`, {
          signal: controller.signal,
        });
        if (stale()) return;
        if (!res.ok) return;
        const data = (await res.json()) as { items?: { text?: string }[] };
        // res.json() 也是异步点：解析期间可能已失焦或发起了新请求，必须再校验一次
        if (stale()) return;
        const next = (data.items ?? [])
          .map((item) => String(item.text ?? ""))
          .filter(Boolean)
          .slice(0, MAX_ITEMS);
        setItems(next);
        setActive(-1);
        setOpen(next.length > 0);
      } catch {
        /* 请求被取消或网络错误：保持现有列表 */
      }
    }, 140);
    return () => {
      clearTimeout(timer);
      // 值变化 / 失焦 / 卸载：中止在途请求并作废旧序号，迟到响应不得 setItems/setOpen
      seqRef.current += 1;
      if (ctrl) {
        ctrl.abort();
        if (abortRef.current === ctrl) abortRef.current = null;
      }
    };
  }, [value, focused]);

  // 点空白处收起
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);

  const go = useCallback(
    (text: string) => {
      setOpen(false);
      setActive(-1);
      router.push(`/search?q=${encodeURIComponent(text)}`);
    },
    [router]
  );

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Escape") {
      setOpen(false);
      setActive(-1);
      return;
    }
    if (!open || items.length === 0) return;

    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((i) => (i + 1) % items.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((i) => (i <= 0 ? items.length - 1 : i - 1));
    } else if (e.key === "Enter" && active >= 0) {
      e.preventDefault();
      go(items[active]);
    }
  };

  return (
    <div className="search-wrap" ref={wrapRef}>
      <form className="search" action="/search" method="get" role="search">
        <input
          type="search"
          name="q"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onFocus={() => {
            focusedRef.current = true;
            setFocused(true);
          }}
          onBlur={() => {
            // 失焦立即中止在途建议请求并作废序号：迟到的响应不能把下拉重新撑开。
            // 下拉项用 onMouseDown + preventDefault 选择，不依赖 blur 后的 click，不会被这里破坏。
            focusedRef.current = false;
            seqRef.current += 1;
            abortRef.current?.abort();
            abortRef.current = null;
            setFocused(false);
          }}
          onKeyDown={onKeyDown}
          placeholder="搜线报：京东 / 纸巾 / 红包…"
          aria-label="搜索线报"
          autoComplete="off"
          role="combobox"
          aria-expanded={open}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={active >= 0 ? `${listId}-${active}` : undefined}
        />
        <button type="submit" aria-label="查询">
          <IconSearch />
        </button>
      </form>

      {open && items.length > 0 ? (
        <ul className="search-suggest" id={listId} role="listbox" aria-label="搜索建议">
          {items.map((text, i) => (
            <li
              key={text}
              id={`${listId}-${i}`}
              role="option"
              aria-selected={i === active}
              onMouseEnter={() => setActive(i)}
              // 用 mousedown 而不是 click：input 的 blur 会先触发，click 可能被吞
              onMouseDown={(e) => {
                e.preventDefault();
                go(text);
              }}
            >
              <span className="search-suggest-text">{text}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
