"use client";

import { useRouter } from "next/navigation";
import { shouldFallbackBack } from "./back-button-logic";

export default function BackButton() {
  const router = useRouter();

  const goBack = () => {
    // window / document 只在事件回调里读取：SSR 渲染期保持纯净
    if (shouldFallbackBack(document.referrer, window.history.length, window.location.origin)) {
      router.push("/");
      return;
    }
    window.history.back();
  };

  return (
    <button type="button" className="btn" aria-label="返回上一页" onClick={goBack}>
      返回上一页
    </button>
  );
}
