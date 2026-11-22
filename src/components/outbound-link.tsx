"use client";

import { useEffect, useRef, useState } from "react";
import type { MouseEvent, ReactNode } from "react";

type OutboundLinkProps = {
  href: string;
  children: ReactNode;
  className?: string;
  rel?: string;
  title?: string;
};

const DEFAULT_REL = "nofollow noopener noreferrer";
const SKIP_KEY = "zh_outbound_skip";

/** 纯函数推导展示用域名，不依赖 window，SSR 与客户端水合结果一致。 */
function displayHost(href: string): string {
  if (href.startsWith("/go/")) return "第三方活动页";
  try {
    return new URL(href).hostname;
  } catch {
    return "第三方网站";
  }
}

/**
 * 外链跳转确认：点击后先弹层提示「即将离开本站」，确认后才真正打开。
 * 保留中键/Ctrl/Cmd/Shift/Alt 点击的浏览器默认行为（新标签、新窗口），
 * 「不再提示」只在用户勾选且点「继续前往」时才写入 sessionStorage。
 */
export default function OutboundLink({ href, children, className, rel, title }: OutboundLinkProps) {
  const [pending, setPending] = useState(false);
  const [skipWanted, setSkipWanted] = useState(false);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const finalRel = rel ?? DEFAULT_REL;
  const host = displayHost(href);

  useEffect(() => {
    if (!pending) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setPending(false);
    };
    document.addEventListener("keydown", onKeyDown);
    cancelRef.current?.focus();
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [pending]);

  const handleClick = (event: MouseEvent<HTMLAnchorElement>) => {
    // 修饰键/非左键交给浏览器默认行为；已被上层阻止的事件也不再拦截
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey ||
      event.altKey
    ) {
      return;
    }
    let skip = false;
    try {
      skip = sessionStorage.getItem(SKIP_KEY) === "1";
    } catch {
      // 隐私模式禁用 storage 时按「需要提示」处理
    }
    if (skip) return;
    event.preventDefault();
    setSkipWanted(false);
    setPending(true);
  };

  const close = () => {
    setSkipWanted(false);
    setPending(false);
  };

  const confirm = () => {
    if (skipWanted) {
      try {
        sessionStorage.setItem(SKIP_KEY, "1");
      } catch {
        // 忽略存储失败
      }
    }
    setPending(false);
  };

  return (
    <>
      <a
        href={href}
        target="_blank"
        rel={finalRel}
        className={className}
        title={title}
        onClick={handleClick}
      >
        {children}
      </a>
      {pending ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="即将离开本站"
          style={{
            position: "fixed",
            inset: 0,
            zIndex: 10000,
            background: "rgba(0, 0, 0, 0.55)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            padding: 16,
          }}
          onClick={close}
        >
          <div
            style={{
              width: "100%",
              maxWidth: 440,
              background: "var(--bg)",
              color: "var(--color-text)",
              borderRadius: 10,
              padding: 24,
              boxShadow: "0 12px 40px rgba(0, 0, 0, 0.3)",
              border: "var(--border-strong)",
            }}
            onClick={(event) => event.stopPropagation()}
          >
            <h2 style={{ margin: "0 0 12px", fontSize: 18 }}>即将离开本站</h2>
            <p style={{ margin: "0 0 12px", lineHeight: 1.7 }}>
              你正在前往第三方网站，请核对域名、价格与活动规则，理性消费；本站仅聚合信息，不参与交易。
            </p>
            <p style={{ margin: "0 0 16px", fontSize: 13 }}>
              目标站点：<strong>{host}</strong>
            </p>
            <label
              style={{
                display: "flex",
                alignItems: "center",
                gap: 8,
                marginBottom: 18,
                fontSize: 13,
              }}
            >
              <input
                type="checkbox"
                checked={skipWanted}
                onChange={(event) => setSkipWanted(event.target.checked)}
              />
              不再提示
            </label>
            <div style={{ display: "flex", gap: 12, justifyContent: "flex-end" }}>
              <button ref={cancelRef} type="button" className="btn" onClick={close}>
                取消
              </button>
              <a
                className="btn btn-primary"
                href={href}
                target="_blank"
                rel={finalRel}
                onClick={confirm}
              >
                继续前往
              </a>
            </div>
          </div>
        </div>
      ) : null}
    </>
  );
}
