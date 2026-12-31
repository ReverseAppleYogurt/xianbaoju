"use client";

import { useEffect, useState } from "react";
import { savePushPreferencesAction } from "@/app/(site)/settings/notify/actions";

const MERGE_WINDOWS = [
  { value: "0", label: "关闭" },
  { value: "300", label: "5 分钟" },
  { value: "600", label: "10 分钟" },
  { value: "900", label: "15 分钟" },
  { value: "1800", label: "30 分钟" },
  { value: "3600", label: "1 小时" },
];

type Phase = "loading" | "nosub" | "unready" | "forbidden" | "error" | "ready";

type PrefsResponse = {
  ok?: boolean;
  exists?: boolean;
  prefs?: { quietStart?: unknown; quietEnd?: unknown; mergeWindowSec?: unknown };
};

export default function PushPreferences() {
  const [phase, setPhase] = useState<Phase>("loading");
  const [endpoint, setEndpoint] = useState("");
  const [quietStart, setQuietStart] = useState("");
  const [quietEnd, setQuietEnd] = useState("");
  const [mergeWindowSec, setMergeWindowSec] = useState("0");

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        if (
          typeof navigator === "undefined" ||
          !("serviceWorker" in navigator) ||
          typeof window === "undefined" ||
          !("PushManager" in window)
        ) {
          if (!cancelled) setPhase("nosub");
          return;
        }
        // 不用 serviceWorker 的 ready 等待：没注册过 SW 时它会永远 pending。
        const registration = await navigator.serviceWorker.getRegistration();
        const sub = registration ? await registration.pushManager.getSubscription() : null;
        if (!sub?.endpoint) {
          if (!cancelled) setPhase("nosub");
          return;
        }
        const res = await fetch(
          "/api/push/preferences?endpoint=" + encodeURIComponent(sub.endpoint)
        );
        if (cancelled) return;
        if (res.status === 403) {
          setPhase("forbidden");
          return;
        }
        if (!res.ok) {
          setPhase("error");
          return;
        }
        const json = (await res.json()) as PrefsResponse;
        if (cancelled) return;
        if (!json || json.exists !== true) {
          setPhase("unready");
          return;
        }
        const prefs = json.prefs ?? {};
        setEndpoint(sub.endpoint);
        setQuietStart(typeof prefs.quietStart === "string" ? prefs.quietStart : "");
        setQuietEnd(typeof prefs.quietEnd === "string" ? prefs.quietEnd : "");
        setMergeWindowSec(
          typeof prefs.mergeWindowSec === "number" && Number.isFinite(prefs.mergeWindowSec)
            ? String(prefs.mergeWindowSec)
            : "0"
        );
        setPhase("ready");
      } catch {
        if (!cancelled) setPhase("error");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  if (phase === "loading") {
    return (
      <p style={{ margin: 0, fontSize: 13, color: "var(--color-text-tertiary)" }}>
        正在读取本机订阅…
      </p>
    );
  }
  if (phase === "nosub") {
    return (
      <p style={{ margin: 0, fontSize: 13, color: "var(--color-text-tertiary)" }}>
        先开启浏览器推送后可设置
      </p>
    );
  }
  if (phase === "unready") {
    return (
      <p style={{ margin: 0, fontSize: 13, color: "var(--color-text-tertiary)" }}>
        当前浏览器订阅尚未在服务端登记，请先在上方重新开启浏览器推送，再设置偏好
      </p>
    );
  }
  if (phase === "forbidden") {
    return (
      <p style={{ margin: 0, fontSize: 13, color: "var(--tag-orange-color)" }}>
        该订阅已绑定其他账号，请用原账号登录后修改
      </p>
    );
  }
  if (phase === "error") {
    return (
      <p style={{ margin: 0, fontSize: 13, color: "var(--tag-orange-color)" }}>
        读取偏好失败，请刷新重试
      </p>
    );
  }

  // 服务端可能存有选项表之外的历史值（如 120 秒）：动态补一项，保证能回显且不被静默改值
  const mergeOptions = MERGE_WINDOWS.some((item) => item.value === mergeWindowSec)
    ? MERGE_WINDOWS
    : [...MERGE_WINDOWS, { value: mergeWindowSec, label: `${mergeWindowSec} 秒` }];

  return (
    <form action={savePushPreferencesAction} style={{ display: "grid", gap: 12 }}>
      <input type="hidden" name="endpoint" value={endpoint} />
      <div className="form-row">
        <div className="field">
          <label htmlFor="quiet-start">免打扰开始（留空则关闭）</label>
          <input
            id="quiet-start"
            type="time"
            name="quietStart"
            value={quietStart}
            onChange={(e) => setQuietStart(e.target.value)}
          />
        </div>
        <div className="field">
          <label htmlFor="quiet-end">免打扰结束（留空则关闭）</label>
          <input
            id="quiet-end"
            type="time"
            name="quietEnd"
            value={quietEnd}
            onChange={(e) => setQuietEnd(e.target.value)}
          />
        </div>
        <div className="field">
          <label htmlFor="merge-window">同类消息合并窗口</label>
          <select
            id="merge-window"
            name="mergeWindowSec"
            value={mergeWindowSec}
            onChange={(e) => setMergeWindowSec(e.target.value)}
          >
            {mergeOptions.map((item) => (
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
