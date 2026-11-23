"use client";

import { useEffect, useRef } from "react";

/**
 * 页面内点击热力埋点（全站，挂在 (site) 布局；后台不挂）：
 * - 捕获阶段监听 click，把视口坐标网格化为 3×3 九宫格桶（左上=1 … 右下=9）；
 * - 元素类别只分 a（链接）/ b（按钮）/ u（其他），不记录选择器与文本，隐私最小；
 * - 节流：单次页面加载最多 30 条、200ms 内合并成一条（取最后位置）；
 * - 上报走 sendBeacon + JSON Blob，符合 CSP connect-src 'self'；失败静默。
 * 服务端校验 path 必须命中真实页面路由白名单，扫描目标写不进统计。
 */
const MAX_PER_VIEW = 30;
const COALESCE_MS = 200;

export default function ClickTracker() {
  const sent = useRef(0);
  const lastAt = useRef(0);
  const pending = useRef<{ path: string; grid: number; el: string } | null>(null);
  const timer = useRef<number | null>(null);

  useEffect(() => {
    const gridOf = (x: number, y: number): number => {
      // 钳制到视口内：某些扩展/合成事件会给出负坐标或超大坐标，桶外值会被服务端白名单丢弃
      const clamp = (v: number, max: number) => Math.max(0, Math.min(v, max));
      const cx = clamp(x, window.innerWidth - 1);
      const cy = clamp(y, window.innerHeight - 1);
      const col = Math.min(2, Math.floor((cx / window.innerWidth) * 3));
      const row = Math.min(2, Math.floor((cy / window.innerHeight) * 3));
      return row * 3 + col + 1;
    };

    const flush = () => {
      timer.current = null;
      const item = pending.current;
      pending.current = null;
      if (!item) return;
      try {
        const payload = JSON.stringify({
          kind: "ui_click",
          // 点击发生时的路径（onClick 已快照）：合并窗口内发生客户端跳转也不串页
          path: item.path,
          grid: item.grid,
          el: item.el,
        });
        const blob = new Blob([payload], { type: "application/json" });
        if (typeof navigator.sendBeacon === "function") {
          navigator.sendBeacon("/api/events", blob);
        } else {
          void fetch("/api/events", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: payload,
            keepalive: true,
          }).catch(() => {});
        }
      } catch {
        /* 埋点失败绝不影响用户 */
      }
    };

    const onClick = (event: MouseEvent) => {
      if (sent.current >= MAX_PER_VIEW) return;
      const target = event.target;
      const el =
        target instanceof Element
          ? target.closest("a")
            ? "a"
            : target.closest("button")
              ? "b"
              : "u"
          : "u";
      pending.current = {
        path: location.pathname,
        grid: gridOf(event.clientX, event.clientY),
        el,
      };
      // 200ms 内的连续点击合并为最后一条；页面隐藏时立即补发
      if (timer.current === null) {
        const now = Date.now();
        const wait = Math.max(0, COALESCE_MS - (now - lastAt.current));
        lastAt.current = now;
        timer.current = window.setTimeout(flush, wait);
      }
      sent.current += 1;
    };

    const onVisibility = () => {
      if (document.visibilityState === "hidden" && timer.current !== null) {
        window.clearTimeout(timer.current);
        flush();
      }
    };

    document.addEventListener("click", onClick, true);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      document.removeEventListener("click", onClick, true);
      document.removeEventListener("visibilitychange", onVisibility);
      if (timer.current !== null) window.clearTimeout(timer.current);
      flush();
    };
  }, []);

  return null;
}
