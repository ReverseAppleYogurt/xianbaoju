"use client";

import { useEffect, useState } from "react";
import { savePushPreferencesAction } from "@/app/(site)/settings/notify/actions";

const MERGE_WINDOWS = [
  { value: "0", label: "关闭" },
  { value: "300", label: "5 分钟" },
  { value: "600", label: "10 分钟" },
  { value: "1800", label: "30 分钟" },
];

export default function PushPreferences() {
  const [endpoint, setEndpoint] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        if (
          typeof navigator === "undefined" ||
          !("serviceWorker" in navigator) ||
          !("PushManager" in window)
        ) {
          return;
        }
        const registration = await navigator.serviceWorker.ready;
        const sub = await registration.pushManager.getSubscription();
        if (!cancelled) setEndpoint(sub?.endpoint ?? null);
      } catch {
        if (!cancelled) setEndpoint(null);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  if (!endpoint) {
    return (
      <p style={{ margin: 0, fontSize: 13, color: "var(--color-text-tertiary)" }}>
        先开启浏览器推送后可设置
      </p>
    );
  }

  return (
    <form action={savePushPreferencesAction} style={{ display: "grid", gap: 12 }}>
      <input type="hidden" name="endpoint" value={endpoint} />
      <div className="form-row">
        <div className="field">
          <label htmlFor="quiet-start">免打扰开始（留空则关闭）</label>
          <input id="quiet-start" type="time" name="quietStart" />
        </div>
        <div className="field">
          <label htmlFor="quiet-end">免打扰结束（留空则关闭）</label>
          <input id="quiet-end" type="time" name="quietEnd" />
        </div>
        <div className="field">
          <label htmlFor="merge-window">同类消息合并窗口</label>
          <select id="merge-window" name="mergeWindowSec" defaultValue="0">
            {MERGE_WINDOWS.map((item) => (
              <option key={item.value} value={item.value}>
                {item.label}
              </option>
            ))}
          </select>
        </div>
      </div>
      <div>
        <button className="btn" type="submit">
          保存推送偏好
        </button>
      </div>
    </form>
  );
}
