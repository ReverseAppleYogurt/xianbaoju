"use client";

import { useEffect, useRef, useState } from "react";

type ShareButtonProps = { title: string; url: string; utmSource?: string; utmMedium?: string };

/** 给分享链接加 UTM：分享带来的回流会在统计里落到 utm 来源，能算清「分享带来多少 PV」。 */
function withUtm(url: string, source: string, medium: string): string {
  try {
    const u = new URL(url);
    u.searchParams.set("utm_source", source);
    u.searchParams.set("utm_medium", medium);
    u.searchParams.set("utm_campaign", "share");
    return u.toString();
  } catch {
    return url;
  }
}

/** 分享按钮：优先系统分享面板，不支持时退化为复制「标题 + 链接」。 */
export default function ShareButton({
  title,
  url,
  utmSource,
  utmMedium = "social",
}: ShareButtonProps) {
  const [done, setDone] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const shareUrl = utmSource ? withUtm(url, utmSource, utmMedium) : url;

  useEffect(() => {
    return () => {
      if (timer.current !== null) clearTimeout(timer.current);
    };
  }, []);

  const flash = () => {
    setDone(true);
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = setTimeout(() => setDone(false), 1600);
  };

  const copyFallback = async () => {
    try {
      await navigator.clipboard.writeText(`${title} ${shareUrl}`);
    } catch {
      const ta = document.createElement("textarea");
      ta.value = `${title} ${shareUrl}`;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
    }
    flash();
  };

  const share = async () => {
    if (typeof navigator.share === "function") {
      try {
        await navigator.share({ title, url: shareUrl });
        return;
      } catch {
        // 用户取消或系统面板不可用：落到复制，保证按钮始终有反馈。
      }
    }
    await copyFallback();
  };

  return (
    <button type="button" className="btn" onClick={share} aria-label="分享本文">
      {done ? "已复制" : "分享本文"}
    </button>
  );
}
