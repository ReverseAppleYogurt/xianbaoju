"use client";

import { useEffect, useRef, useState } from "react";

type ShareButtonProps = { title: string; url: string };

/** 分享按钮：优先系统分享面板，不支持时退化为复制「标题 + 链接」。 */
export default function ShareButton({ title, url }: ShareButtonProps) {
  const [done, setDone] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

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
      await navigator.clipboard.writeText(`${title} ${url}`);
    } catch {
      const ta = document.createElement("textarea");
      ta.value = `${title} ${url}`;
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
        await navigator.share({ title, url });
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
