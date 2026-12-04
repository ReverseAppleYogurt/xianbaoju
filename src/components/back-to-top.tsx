"use client";

import { useSyncExternalStore } from "react";
import { BACK_TO_TOP_THRESHOLD, shouldShowBackToTop } from "./back-to-top-logic";

function subscribe(onStoreChange: () => void) {
  window.addEventListener("scroll", onStoreChange, { passive: true });
  // 视口变矮后原本够长的页面可能不再需要按钮，resize 也重新取一次快照
  window.addEventListener("resize", onStoreChange, { passive: true });
  return () => {
    window.removeEventListener("scroll", onStoreChange);
    window.removeEventListener("resize", onStoreChange);
  };
}

function getSnapshot() {
  return shouldShowBackToTop(window.scrollY, BACK_TO_TOP_THRESHOLD);
}

function getServerSnapshot() {
  return false;
}

export default function BackToTop() {
  const visible = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);

  return (
    <button
      type="button"
      className="back-to-top"
      data-visible={visible ? "1" : "0"}
      aria-label="回到顶部"
      title="回到顶部"
      onClick={() => {
        const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
        window.scrollTo({ top: 0, behavior: reduced ? "auto" : "smooth" });
      }}
    >
      ↑<span className="back-to-top-label">顶部</span>
    </button>
  );
}
