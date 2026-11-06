"use client";

import { useEffect } from "react";
import Link from "next/link";

export default function ErrorPage({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    console.error("[page-error]", error.message, error.digest ?? "");
  }, [error]);

  return (
    <div style={{ minHeight: "60vh", display: "grid", placeItems: "center", padding: 40 }}>
      <div style={{ textAlign: "center", maxWidth: 420 }}>
        <div style={{ fontSize: 40, fontWeight: 700, color: "var(--color-text-tertiary)" }}>
          出错了
        </div>
        <p style={{ color: "var(--color-text-secondary)", margin: "12px 0 20px", fontSize: 13 }}>
          页面渲染失败，可能是数据源暂时不可用。可以重试一次。
          {error.digest ? <span className="dim">（错误号 {error.digest}）</span> : null}
        </p>
        <div style={{ display: "flex", gap: 10, justifyContent: "center" }}>
          <button className="btn btn-primary" onClick={reset} type="button">
            重试
          </button>
          <Link className="btn" href="/">
            回到首页
          </Link>
        </div>
      </div>
    </div>
  );
}
