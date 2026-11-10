"use client";

import { useEffect, useState } from "react";

function urlBase64ToUint8Array(base64: string): Uint8Array {
  const padding = "=".repeat((4 - (base64.length % 4)) % 4);
  const normalized = (base64 + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(normalized);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

export default function PushOptIn({ publicKey }: { publicKey: string }) {
  const [status, setStatus] = useState<"idle" | "ok" | "denied" | "unsupported" | "error">("idle");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (
      typeof navigator === "undefined" ||
      !("serviceWorker" in navigator) ||
      !("PushManager" in window) ||
      typeof Notification === "undefined"
    ) {
      // 能力检测只能在浏览器环境做，挂载后同步一次状态
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setStatus("unsupported");
      setMessage("当前浏览器不支持 Web Push（iOS 需 16.4+ 且添加到主屏幕）");
      return;
    }

    // 已有订阅可能是在未登录时创建的（user_id=0）。登录后进到本页静默重报一次，
    // 让服务端把绑定更新成当前账号；否则分发查不到该用户的规则，会按「无规则」全量推送。
    // 用 getRegistration 而不是 ready：没注册过 SW 时 ready 会永远 pending。
    void (async () => {
      try {
        if (Notification.permission !== "granted") return;
        const reg = await navigator.serviceWorker.getRegistration();
        const sub = await reg?.pushManager.getSubscription();
        if (!sub) return;
        await fetch("/api/push/subscribe", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(sub.toJSON()),
        });
      } catch {
        // 重绑失败不影响页面可用性，用户仍可手动点「开启浏览器推送」
      }
    })();
  }, []);

  const enable = async () => {
    if (!publicKey) {
      setStatus("error");
      setMessage("服务端未配置 VAPID 公钥，请设置 NEXT_PUBLIC_VAPID_PUBLIC_KEY");
      return;
    }
    setBusy(true);
    try {
      const permission = await Notification.requestPermission();
      if (permission !== "granted") {
        setStatus("denied");
        setMessage("通知权限被拒绝，可在浏览器站点设置里重新开启");
        return;
      }
      const reg = await navigator.serviceWorker.register("/sw.js");
      await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(publicKey) as unknown as BufferSource,
      });
      const res = await fetch("/api/push/subscribe", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(sub.toJSON()),
      });
      if (!res.ok) throw new Error("订阅保存失败");
      setStatus("ok");
      setMessage("已开启，新线报会推送到这台设备");
    } catch (err) {
      setStatus("error");
      setMessage((err as Error).message || "订阅失败");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div>
      <button className="btn btn-primary" type="button" onClick={enable} disabled={busy}>
        {busy ? "正在订阅…" : "开启浏览器推送"}
      </button>
      {message && (
        <p
          style={{
            marginTop: 10,
            fontSize: 12,
            color:
              status === "ok"
                ? "var(--tag-green-color)"
                : status === "idle"
                  ? "var(--color-text-tertiary)"
                  : "var(--tag-orange-color)",
          }}
        >
          {message}
        </p>
      )}
    </div>
  );
}
