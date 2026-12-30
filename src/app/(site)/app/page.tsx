import type { Metadata } from "next";
import { headers } from "next/headers";
import { faqPageJsonLd, jsonLdSafe } from "@/lib/seo-geo";
import { SITE_CORE_KEYWORDS, pageKeywords } from "@/lib/seo-keywords";

export const metadata: Metadata = {
  title: "安装线报局",
  description:
    "把线报局安装到手机桌面或电脑：Android、Chrome、Edge 与 iOS Safari 的分步安装指南，装好后可实时接收线报、优惠与红包活动推送通知。",
  keywords: pageKeywords(
    [
      "安装线报局",
      "PWA",
      "添加到主屏幕",
      "桌面应用",
      "Android安装",
      "iOS Safari",
      "离线查看",
      "推送通知",
    ],
    SITE_CORE_KEYWORDS
  ),
  alternates: { canonical: "/app" },
};

const PLATFORMS = [
  {
    key: "chromium",
    name: "Android / 桌面 Chrome、Edge",
    badge: "最省事",
    steps: [
      "用 Chrome 或 Edge 打开本站首页，停留几秒等页面加载完。",
      "地址栏右侧会出现「安装」图标（显示器加箭头）；没有的话点右上角「⋮ / ⋯」菜单，选「安装应用」或「添加到主屏幕」。",
      "弹窗里确认名称「线报局」，点「安装」，桌面会多一个图标。",
      "之后从图标打开即是全屏无地址栏的独立窗口，列表支持离线查看。",
    ],
    note: "桌面版 Chrome / Edge 同一套流程，安装后可在开始菜单或应用列表里找到「线报局」。",
  },
  {
    key: "ios",
    name: "iOS / iPadOS（Safari，16.4+）",
    badge: "需 Safari",
    steps: [
      "必须用 Safari 打开本站（微信、夸克等内置浏览器不支持安装）。",
      "点击底部工具栏中间的「分享」按钮（方框加向上箭头）。",
      "在菜单里向下滑，选择「添加到主屏幕」，确认名称后点「添加」。",
      "从主屏图标启动，才会被识别为独立应用；推送也要求 iOS / iPadOS 16.4 及以上。",
    ],
    note: "低于 16.4 的 iOS 只能装图标、收不到网页推送，建议升级系统或改用其他推送通道。",
  },
];

const FAQ = [
  {
    q: "为什么没有 APK 安装包？",
    a: "线报局是 PWA（渐进式网页应用），安装后同样是独立图标、全屏打开、可离线看列表，不需要经过应用商店审核，也不用担心下载到改包。",
  },
  {
    q: "装了之后怎么收新线报推送？",
    a: "先在本站完成推送配置（Bark、ntfy、钉钉、飞书等），再在系统里允许通知权限；iOS 必须从主屏图标启动并处于 16.4+ 才会弹出授权。",
  },
  {
    q: "不想要了怎么卸载？",
    a: "Android：长按桌面图标 →「卸载」或拖到删除区；iOS：长按图标 →「移除 App」→「删除」。桌面 Chrome / Edge 可在应用窗口右上角菜单里选「卸载线报局」，数据不会影响网页版。",
  },
];

export default async function InstallAppPage() {
  // FAQPage 结构化数据：真实 Q&A 直接来自本页数据源，带 CSP 同一 nonce、唯一 jsonLdSafe
  const nonce = (await headers()).get("x-nonce") ?? undefined;
  const faqLd = jsonLdSafe(faqPageJsonLd(FAQ));
  return (
    <>
      <script
        type="application/ld+json"
        nonce={nonce}
        dangerouslySetInnerHTML={{ __html: faqLd }}
      />
      <h1 className="sr-only">安装线报局</h1>

      <div className="section-title" style={{ marginTop: 0 }}>
        安装到桌面
        <span className="dim" style={{ fontSize: 12, letterSpacing: 0 }}>
          一次安装，像 App 一样用
        </span>
      </div>

      <div className="panel" style={{ padding: "16px 18px", marginBottom: 18 }}>
        <p
          style={{ margin: 0, color: "var(--color-text-secondary)", fontSize: 13, lineHeight: 1.8 }}
        >
          装到桌面之后：点图标秒开，没有浏览器地址栏；断网时也能翻已经看过的列表；配合推送配置，新线报
          几秒内就到你手上。不占应用商店名额，也不用额外下载几十兆的安装包。
        </p>
      </div>

      {PLATFORMS.map((p) => (
        <section key={p.key} className="panel" style={{ padding: "16px 18px", marginBottom: 14 }}>
          <h2
            style={{ fontSize: 14, marginBottom: 4, display: "flex", alignItems: "center", gap: 8 }}
          >
            {p.name}
            <span className="tag tag-blue" style={{ fontWeight: 400 }}>
              {p.badge}
            </span>
          </h2>
          <ol
            style={{
              paddingLeft: 18,
              margin: "10px 0 0",
              color: "var(--color-text-secondary)",
              fontSize: 13,
              lineHeight: 1.9,
            }}
          >
            {p.steps.map((s) => (
              <li key={s} style={{ listStyle: "decimal", marginBottom: 4 }}>
                {s}
              </li>
            ))}
          </ol>
          <p
            style={{
              margin: "10px 0 0",
              fontSize: 12,
              color: "var(--color-text-tertiary)",
              lineHeight: 1.7,
            }}
          >
            {p.note}
          </p>
        </section>
      ))}

      <div className="section-title">常见问题</div>
      <div className="panel" style={{ padding: "4px 18px", marginBottom: 18 }}>
        {FAQ.map((item, i) => (
          <div
            key={item.q}
            style={{
              padding: "12px 0",
              borderTop: i === 0 ? "none" : "1px dashed rgba(128,128,128,0.28)",
            }}
          >
            <h3 style={{ fontSize: 13, margin: "0 0 6px", fontWeight: 500 }}>{item.q}</h3>
            <p
              style={{
                margin: 0,
                fontSize: 13,
                lineHeight: 1.8,
                color: "var(--color-text-secondary)",
              }}
            >
              {item.a}
            </p>
          </div>
        ))}
      </div>

      <div
        className="panel"
        style={{ padding: "16px 18px", display: "flex", gap: 10, flexWrap: "wrap" }}
      >
        <a className="btn btn-primary" href="/push">
          配置推送通道
        </a>
        <a className="btn" href="/settings/notify">
          通知与订阅设置
        </a>
        <a className="btn" href="/settings/account">
          账号与隐私
        </a>
      </div>
    </>
  );
}
