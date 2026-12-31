"use client";

import { useEffect, useState } from "react";

type Status = "idle" | "ok" | "warn" | "off" | "denied" | "unsupported" | "error";

// 同一页面会话内，同一 endpoint 只向服务端重报一次（幂等去重）：
// 已成功同步的不再重复 POST；失败也只提示一次，避免每次挂载都重复报错。
let reportedEndpoint = "";
let reportedOk = false;

function urlBase64ToUint8Array(base64: string): Uint8Array {
  const padding = "=".repeat((4 - (base64.length % 4)) % 4);
  const normalized = (base64 + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(normalized);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

/** 等新注册的 SW 激活后再 subscribe；不用 serviceWorker 的 ready（未注册时它会一直 pending） */
function waitForActivation(
  registration: ServiceWorkerRegistration
): Promise<ServiceWorkerRegistration> {
  const worker = registration.installing ?? registration.waiting;
  if (registration.active || !worker) return Promise.resolve(registration);
  if (worker.state === "activated" || worker.state === "redundant") {
    return Promise.resolve(registration);
  }
  return new Promise((resolve) => {
    worker.addEventListener("statechange", () => {
      if (worker.state === "activated" || worker.state === "redundant") resolve(registration);
    });
  });
}

export default function PushOptIn({ publicKey }: { publicKey: string }) {
  const [status, setStatus] = useState<Status>("idle");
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

    let cancelled = false;
    // 已有订阅可能是在未登录时创建的（user_id=0）。登录后进到本页静默重报一次，
    // 让服务端把绑定更新成当前账号；否则分发查不到该用户的规则，会按「无规则」全量推送。
    // 用 getRegistration 而不是 serviceWorker 的 ready 等待：没注册过 SW 时后者会永远 pending。
    void (async () => {
      try {
        const reg = await navigator.serviceWorker.getRegistration();
        const sub = reg ? await reg.pushManager.getSubscription() : null;
        if (!sub || cancelled) return;
        setStatus("ok");
        setMessage("已开启浏览器推送，新线报会推送到这台设备");
        if (reportedEndpoint === sub.endpoint) {
          if (reportedOk) return;
          setStatus("warn");
          setMessage("已开启浏览器推送，但同步到服务端失败，请稍后重新开启浏览器推送");
          return;
        }
        let res: Response | null = null;
        try {
          res = await fetch("/api/push/subscribe", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(sub.toJSON()),
          });
        } catch {
          res = null;
        }
        if (cancelled) return;
        reportedEndpoint = sub.endpoint;
        reportedOk = Boolean(res && res.ok);
        if (reportedOk) {
          setStatus("ok");
          setMessage("已开启浏览器推送，新线报会推送到这台设备");
        } else {
          setStatus("warn");
          setMessage("已开启浏览器推送，但同步到服务端失败，请稍后重新开启浏览器推送");
        }
      } catch {
        if (!cancelled) {
          setStatus("error");
          setMessage("读取本机订阅失败，请刷新页面后重试");
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const enable = async () => {
    if (!publicKey) {
      setStatus("error");
      setMessage(
        "服务端未配置 VAPID 公钥，请设置 VAPID_PUBLIC_KEY 或 NEXT_PUBLIC_VAPID_PUBLIC_KEY（任一即可）"
      );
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
      const active = await waitForActivation(reg);
      const sub = await active.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(publicKey) as unknown as BufferSource,
      });
      let res: Response | null = null;
      try {
        res = await fetch("/api/push/subscribe", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(sub.toJSON()),
        });
      } catch {
        res = null;
      }
      reportedEndpoint = sub.endpoint;
      reportedOk = Boolean(res && res.ok);
      if (!reportedOk) {
        setStatus("warn");
        setMessage("订阅已保存在本机，但同步到服务端失败，请稍后重试");
        return;
      }
      setStatus("ok");
      setMessage("已开启浏览器推送，新线报会推送到这台设备");
    } catch (err) {
      setStatus("error");
      setMessage((err as Error).message || "订阅失败");
    } finally {
      setBusy(false);
    }
  };

  const disable = async () => {
    setBusy(true);
    try {
      const reg = await navigator.serviceWorker.getRegistration();
      const sub = await reg?.pushManager.getSubscription();
      if (!sub) {
        setStatus("idle");
        setMessage("这台设备当前没有浏览器推送订阅");
        return;
      }
      // 先在本机退订：即使服务端清理失败，也不会再收到通知。
      // 服务端只删本人/匿名订阅；已登录但订阅归属他人时会返回 403，
      // 那条记录会在下次推送收到 404/410 时由 sendWebpush 自动清理。
      const payload = JSON.stringify(sub.toJSON());
      await sub.unsubscribe();
      let res: Response | null = null;
      try {
        res = await fetch("/api/push/subscribe", {
          method: "DELETE",
          headers: { "Content-Type": "application/json" },
          body: payload,
        });
      } catch {
        res = null;
      }
      if (res && res.ok) {
        reportedEndpoint = "";
        reportedOk = false;
        setStatus("off");
        setMessage("已关闭浏览器推送，这台设备不会再收到新线报通知");
      } else {
        setStatus("off");
        setMessage("已在本机关闭；服务端记录未清除（关闭请求失败），下次发送失效时会自动清理");
      }
    } catch (err) {
      setStatus("error");
      setMessage((err as Error).message || "关闭失败");
    } finally {
      setBusy(false);
    }
  };

  const subscribed = status === "ok" || status === "warn";

  return (
    <div>
      <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
        <button className="btn btn-primary" type="button" onClick={enable} disabled={busy}>
          {busy ? "正在订阅…" : subscribed ? "已开启浏览器推送" : "开启浏览器推送"}
        </button>
        <button className="btn btn-ghost" type="button" onClick={disable} disabled={busy}>
          关闭浏览器推送
        </button>
      </div>
      {message && (
        <p
          style={{
            marginTop: 10,
            fontSize: 12,
            color:
              status === "ok" || status === "off"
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
