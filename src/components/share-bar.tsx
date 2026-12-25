"use client";

import { useEffect, useRef, useState } from "react";
import { buildShareActions } from "../lib/share.ts";
import type { SharePlatform } from "../lib/share.ts";

type ShareBarProps = {
  title: string;
  url: string;
  description?: string;
  utmMedium?: string;
  className?: string;
};

export default function ShareBar({
  title,
  url,
  description,
  utmMedium,
  className = "share-bar",
}: ShareBarProps) {
  const [clientUrl, setClientUrl] = useState("");
  const [copiedPlatform, setCopiedPlatform] = useState<SharePlatform | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // url 为空时等挂载后取当前页地址；SSR 首屏不写 window，也不留空交互。
  useEffect(() => {
    if (!url) queueMicrotask(() => setClientUrl(window.location.href));
  }, [url]);

  useEffect(() => {
    return () => {
      if (timer.current !== null) clearTimeout(timer.current);
    };
  }, []);

  const flashCopied = (platform: SharePlatform) => {
    setCopiedPlatform(platform);
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      setCopiedPlatform(null);
      timer.current = null;
    }, 1600);
  };

  const copy = async (platform: SharePlatform, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "");
      ta.setAttribute("aria-hidden", "true");
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
    }
    flashCopied(platform);
  };

  const actions = buildShareActions({
    title,
    url: url || clientUrl,
    description,
    utmMedium,
  });

  return (
    <div className={className}>
      {actions.map((action) => {
        const visible = copiedPlatform === action.platform ? "已复制" : action.label;
        if (action.mode === "open") {
          const disabled = !action.href;
          return (
            <a
              key={action.platform}
              className="btn btn-ghost"
              data-share={action.platform}
              aria-label={`分享到${action.label}`}
              aria-disabled={disabled ? "true" : undefined}
              tabIndex={disabled ? -1 : undefined}
              href={action.href || undefined}
              target="_blank"
              rel="nofollow noopener noreferrer"
              title={action.hint}
            >
              {visible}
            </a>
          );
        }
        return (
          <button
            key={action.platform}
            type="button"
            className="btn btn-ghost"
            data-share={action.platform}
            aria-label={`分享到${action.label}`}
            disabled={!action.copyText}
            title={action.hint}
            onClick={() => {
              if (action.copyText) void copy(action.platform, action.copyText);
            }}
          >
            {visible}
          </button>
        );
      })}
    </div>
  );
}
