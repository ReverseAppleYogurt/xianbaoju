import type { Metadata } from "next";
import Link from "next/link";

import SubscribeForm from "./form";

export const metadata: Metadata = {
  title: "订阅每日精选",
  description:
    "每天一封邮件，只发过去 24 小时里最值得点的线报，一分钟看完。随时一键退订，不发广告。",
  alternates: { canonical: "/subscribe" },
};

export default function SubscribePage() {
  return (
    <>
      <h1 className="sr-only">订阅每日精选</h1>
      <div className="section-title" style={{ marginTop: 0 }}>
        订阅每日精选
        <span className="dim" style={{ fontSize: 12, letterSpacing: 0 }}>
          每天一封，一分钟看完
        </span>
      </div>

      <div className="notice" style={{ marginBottom: 16 }}>
        本站每天新增上万条线报，全看完不现实。我们挑出过去 24 小时里<strong>最多人点开</strong>的 8
        条，每天一封邮件发给你；不推广告、不卖给第三方，随时在邮件底部一键退订。
      </div>

      <div className="panel" style={{ padding: "16px 18px", marginBottom: 16 }}>
        <SubscribeForm />
      </div>

      <div className="panel" style={{ padding: "16px 18px", marginBottom: 16 }}>
        <h2 style={{ fontSize: 14, marginBottom: 10 }}>为什么是邮件</h2>
        <ul
          style={{
            paddingLeft: 18,
            margin: 0,
            color: "var(--color-text-secondary)",
            fontSize: 13,
            lineHeight: 1.7,
          }}
        >
          <li style={{ listStyle: "disc", marginBottom: 4 }}>
            浏览器推送（Web Push）与「添加到主屏幕」都要求 HTTPS，本站当前还在备案流程中， 暂时用纯
            HTTP 提供访问，所以先用邮件这条最稳的通道。
          </li>
          <li style={{ listStyle: "disc", marginBottom: 4 }}>
            邮件不依赖浏览器权限，手机 / 电脑 / 换设备都能收；用邮箱规则还能自己归档。
          </li>
          <li style={{ listStyle: "disc" }}>不想看了？邮件底部一键退订，立刻生效，不需要登录。</li>
        </ul>
      </div>

      <div className="notice" style={{ marginBottom: 16 }}>
        更喜欢别的形式？<Link href="/push">查看推送方式</Link>（Bark / ntfy / 钉钉等站长级通道），
        或者订阅 <Link href="/rss.xml">RSS</Link> 放到阅读器里。
      </div>
    </>
  );
}
