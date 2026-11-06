import type { Metadata } from "next";
import Link from "next/link";
import PushOptIn from "@/components/push-opt-in";
import { currentUser } from "@/lib/user-auth";

export const metadata: Metadata = { title: "推送设置", robots: { index: false } };
export const dynamic = "force-dynamic";

export default async function NotifySettings() {
  const user = await currentUser();
  const publicKey = process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY ?? "";

  return (
    <>
      <h1 className="sr-only">推送设置</h1>
      <div className="section-title" style={{ marginTop: 0 }}>
        推送设置
        <span className="dim" style={{ fontSize: 12, letterSpacing: 0 }}>
          站内 SSE 即时刷新 + 浏览器推送到设备
        </span>
      </div>

      <div className="panel" style={{ padding: 18, marginBottom: 16 }}>
        <h2 style={{ fontSize: 14, marginBottom: 8 }}>浏览器推送（Web Push）</h2>
        <p style={{ margin: "0 0 12px", fontSize: 13, color: "var(--color-text-secondary)" }}>
          不装 App 也能收：授权后，命中的新线报会推送到当前浏览器。iOS 需要 16.4+
          并先「添加到主屏幕」。
        </p>
        <PushOptIn publicKey={publicKey} />
        {!publicKey && (
          <div className="notice warn" style={{ marginTop: 12 }}>
            服务端尚未配置 VAPID：执行{" "}
            <code className="mono">npx web-push generate-vapid-keys</code>， 把公私钥分别写入
            `NEXT_PUBLIC_VAPID_PUBLIC_KEY` 与 `VAPID_PRIVATE_KEY` 后重启。
          </div>
        )}
      </div>

      <div className="panel" style={{ padding: 18 }}>
        <h2 style={{ fontSize: 14, marginBottom: 8 }}>其他通道</h2>
        <p style={{ margin: "0 0 10px", fontSize: 13, color: "var(--color-text-secondary)" }}>
          Bark / ntfy / 钉钉 / 飞书 / 企业微信 在后台统一配置，支持按频道、关键词、最低价格过滤。
        </p>
        <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
          <Link className="btn" href="/push">
            查看配置文档
          </Link>
          <Link className="btn" href="/admin/push">
            管理推送通道
          </Link>
          {user ? null : (
            <Link className="btn btn-primary" href="/login?next=/settings/notify">
              登录后绑定
            </Link>
          )}
        </div>
      </div>
    </>
  );
}
