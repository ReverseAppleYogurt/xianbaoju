"use client";

import { useEffect, useRef } from "react";

/**
 * 详情页停留埋点：页面可见时开始计时，切走标签页/关闭页面时用 sendBeacon 上报一次。
 * 同源 POST + JSON Blob，符合站点 CSP 的 connect-src 'self' 与 Trusted Types（无 innerHTML）。
 * 只在真正停留超过 2 秒时上报一次，避免刷新/误触污染统计；上报失败静默。
 */
export default function PostDwellTracker({ postId }: { postId: number }) {
  const sent = useRef(false);
  const started = useRef(0);

  useEffect(() => {
    if (!Number.isSafeInteger(postId) || postId <= 0) return;
    started.current = Date.now();

    const send = () => {
      if (sent.current || !started.current) return;
      if (Date.now() - started.current < 2000) return;
      sent.current = true;
      try {
        const blob = new Blob([JSON.stringify({ kind: "dwell", postId })], {
          type: "application/json",
        });
        if (typeof navigator.sendBeacon === "function") {
          navigator.sendBeacon("/api/events", blob);
        } else {
          void fetch("/api/events", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ kind: "dwell", postId }),
            keepalive: true,
          }).catch(() => {});
        }
      } catch {
        /* 埋点失败绝不影响用户 */
      }
    };

    const onVisibility = () => {
      if (document.visibilityState === "hidden") send();
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", send);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", send);
      send();
    };
  }, [postId]);

  return null;
}
