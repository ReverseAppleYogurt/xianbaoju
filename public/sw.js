/* 线报局 Service Worker：只负责 Web Push 展示与点击跳转 */
self.addEventListener("install", (event) => event.waitUntil(self.skipWaiting()));
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("push", (event) => {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch {
    payload = { title: "线报局", body: event.data ? event.data.text() : "" };
  }

  const title = payload.title || "线报局";
  const options = {
    body: payload.body || "",
    icon: "/icon.svg",
    badge: "/icon.svg",
    tag: payload.tag || "zihaixb",
    data: { url: payload.url || "/" },
  };

  event.waitUntil(
    self.registration
      .showNotification(title, options)
      .catch((err) => console.warn("showNotification failed", err))
  );
});

function safePushUrl(raw) {
  if (typeof raw !== "string" || !raw) return "/";
  try {
    const parsed = new URL(raw, self.location.origin);
    if (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      parsed.origin === self.location.origin &&
      parsed.href.startsWith(self.location.origin + "/")
    ) {
      return parsed.href;
    }
  } catch {
    // 非法 URL 回落首页
  }
  return "/";
}

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = safePushUrl(event.notification.data && event.notification.data.url);
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if ("focus" in client && client.url.includes(self.location.origin)) {
          const nav = Promise.resolve(client.navigate(url)).catch((err) =>
            console.warn("client.navigate failed", err)
          );
          return Promise.all([nav, client.focus()]);
        }
      }
      return self.clients.openWindow(url);
    })
  );
});

function b64url(buffer) {
  return btoa(String.fromCharCode(...new Uint8Array(buffer)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

self.addEventListener("pushsubscriptionchange", (event) => {
  event.waitUntil(
    (async () => {
      try {
        const key =
          (event.newSubscription &&
            event.newSubscription.options &&
            event.newSubscription.options.applicationServerKey) ||
          (event.oldSubscription &&
            event.oldSubscription.options &&
            event.oldSubscription.options.applicationServerKey);
        if (!key) {
          console.warn("[sw] pushsubscriptionchange: 找不到 applicationServerKey，跳过重报");
          return;
        }
        let sub = event.newSubscription;
        if (!sub) {
          sub = await self.registration.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey: key,
          });
        }
        const p256dh = sub.getKey("p256dh");
        const auth = sub.getKey("auth");
        if (!p256dh || !auth) {
          console.warn("[sw] pushsubscriptionchange: 新订阅缺少 p256dh/auth，跳过重报");
          return;
        }
        const res = await fetch("/api/push/subscribe", {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            endpoint: sub.endpoint,
            keys: { p256dh: b64url(p256dh), auth: b64url(auth) },
          }),
        });
        if (!res.ok) {
          console.warn("[sw] pushsubscriptionchange: 重报失败", res.status);
        }
      } catch (err) {
        console.warn("[sw] pushsubscriptionchange: 重报异常", err);
      }
    })()
  );
});
