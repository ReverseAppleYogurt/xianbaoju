"use client";

import { useEffect, useRef, useState } from "react";
import { buildSystemShareText, postQrDataUrl, postShareUrl } from "../lib/post-share.ts";

type PostShareExtrasProps = {
  postId: number;
  title: string;
  url: string;
};

function isAbortError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "name" in error &&
    (error as { name?: unknown }).name === "AbortError"
  );
}

/** 详情页便捷分享：系统分享（不支持则复制）与扫码直达本条线报。 */
export default function PostShareExtras({ postId, title, url }: PostShareExtrasProps) {
  const [copied, setCopied] = useState(false);
  const [qrOpen, setQrOpen] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const qrSrc = postQrDataUrl(postId, "qr_post");
  // 系统分享与不支持 navigator.share 时的复制兜底共用同一条带 UTM 的链接
  const systemShareUrl = postShareUrl(postId, "system_share") || url;

  useEffect(() => {
    return () => {
      if (timer.current !== null) clearTimeout(timer.current);
    };
  }, []);

  const flashCopied = () => {
    setCopied(true);
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      setCopied(false);
      timer.current = null;
    }, 1600);
  };

  const copyFallback = async () => {
    const text = `${title} ${systemShareUrl}`;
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
    flashCopied();
  };

  const handleSystemShare = async () => {
    const payload = buildSystemShareText(title, systemShareUrl);
    if (typeof navigator.share === "function" && payload.url) {
      try {
        await navigator.share(payload);
        return;
      } catch (error) {
        if (isAbortError(error)) return;
      }
    }
    await copyFallback();
  };

  return (
    <div className="post-share-extras">
      <button
        type="button"
        className="btn btn-ghost"
        data-post-share="system"
        aria-label="系统分享本条"
        onClick={() => void handleSystemShare()}
      >
        {copied ? "已复制" : "系统分享"}
      </button>
      <button
        type="button"
        className="btn btn-ghost"
        data-post-share="qr-toggle"
        aria-label="扫码分享本条"
        aria-expanded={qrOpen}
        onClick={() => setQrOpen((open) => !open)}
      >
        扫码分享
      </button>
      {qrOpen && qrSrc ? (
        <div className="post-share-qr">
          {qrSrc ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={qrSrc} alt="扫码打开本条线报" width={144} height={144} loading="lazy" />
          ) : null}
          <span>手机扫码直达本条线报</span>
        </div>
      ) : null}
    </div>
  );
}
