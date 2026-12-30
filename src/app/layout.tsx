import type { Metadata, Viewport } from "next";
import { cookies, headers } from "next/headers";
import "./globals.css";
import WorkCurtain from "@/components/work-curtain";
import { OG_IMAGE_URL } from "@/lib/site-config";
import { SITE_URL, jsonLdSafe, normalizeSite, siteJsonLd } from "@/lib/seo-geo";
import { SITE_CORE_KEYWORDS } from "@/lib/seo-keywords";
// 只接受 https 的自定义分享图；未配置时回落到 /opengraph-image 生成的 1200×630 PNG 位图
// （社交平台抓取器不渲染 SVG，原图标不能作为分享卡片；NEXT_PUBLIC_OG_IMAGE_URL 仍可覆盖）
const OG_IMAGE = /^https:\/\//.test(OG_IMAGE_URL)
  ? OG_IMAGE_URL
  : `${normalizeSite(SITE_URL)}/opengraph-image`;
const OG_IMAGE_ALT = "线报局 · 实时线报 · 好价羊毛一网打尽";

const SITE_TITLE = "线报局 - 实时监控 · AI 精选 · 好价羊毛一网打尽";
const SITE_DESCRIPTION =
  "线报局：全网实时追踪电商活动、优惠信息、优惠券、红包、好价与羊毛线报，涵盖京东、淘宝、拼多多等平台活动入口、活动口令、活动时间、线报内容与用户评论，AI 去重精选、每日更新，支持 Bark / ntfy / 钉钉 / 飞书 推送通知。";

// 站长平台验证改为配置驱动：不配就不输出 meta 标签，避免把占位 token 发到线上。
// 对应的域名所有权验证与 sitemap 提交由运营侧完成，见 docs/SEO-GEO管理手册.md。
const otherVerification: Record<string, string> = {};
if (process.env.BAIDU_SITE_VERIFICATION) {
  otherVerification["baidu-site-verification"] = process.env.BAIDU_SITE_VERIFICATION;
}
if (process.env.BING_SITE_VERIFICATION) {
  otherVerification["msvalidate.01"] = process.env.BING_SITE_VERIFICATION;
}
const verification: NonNullable<Metadata["verification"]> = {
  ...(process.env.GOOGLE_SITE_VERIFICATION ? { google: process.env.GOOGLE_SITE_VERIFICATION } : {}),
  ...(Object.keys(otherVerification).length ? { other: otherVerification } : {}),
};

export const metadata: Metadata = {
  metadataBase: new URL(normalizeSite(SITE_URL)),
  title: {
    default: SITE_TITLE,
    template: "%s - 线报局",
  },
  description: SITE_DESCRIPTION,
  keywords: [...SITE_CORE_KEYWORDS],
  applicationName: "线报局",
  authors: [{ name: "线报局" }],
  openGraph: {
    type: "website",
    siteName: "线报局",
    title: "线报局 - 全网线报，一局掌握",
    description: "实时线报流 · AI 精选 · 多通道推送",
    locale: "zh_CN",
    images: [{ url: OG_IMAGE, width: 1200, height: 630, alt: OG_IMAGE_ALT }],
  },
  // Next 16 的 twitter 是整对象替换：images 必须显式写全，否则图片/尺寸/alt 丢失
  twitter: {
    card: "summary_large_image",
    title: SITE_TITLE,
    description: SITE_DESCRIPTION,
    images: [{ url: OG_IMAGE, width: 1200, height: 630, alt: OG_IMAGE_ALT }],
  },
  robots: { index: true, follow: true },
  // canonical 由各页面自行声明，根级声明会污染所有子页
  alternates: { types: { "application/rss+xml": "/rss.xml" } },
  ...(Object.keys(verification).length ? { verification } : {}),
};

export const viewport: Viewport = {
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#f4efe6" },
    { media: "(prefers-color-scheme: dark)", color: "#1c1a17" },
  ],
  width: "device-width",
  initialScale: 1,
};

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const jar = await cookies();
  // 生产 CSP 用 nonce 放行内联 JSON-LD；与 proxy.ts 注入的 x-nonce 保持一致。
  // x-pathname 同样由 proxy 覆盖写入，供上班模式返回条回跳当前站内页面（不信任客户端头）。
  const hdr = await headers();
  const nonce = hdr.get("x-nonce") ?? undefined;
  const exitNext = hdr.get("x-pathname") ?? "/";
  const siteLd = jsonLdSafe(siteJsonLd(SITE_URL));
  const theme = jar.get("theme")?.value;
  const cls =
    theme === "dark-theme" ? "dark-theme" : theme === "work-theme" ? "work-theme" : "light-theme";

  // 仅开发环境：IDE 预览容器会注入定位脚本，个别版本会在页面元素为空时抛
  // getBoundingClientRect 空引用，导致控制台出现 "Script error."。这里做一层兜底，
  // 只拦截「无来源文件 + 该错误特征」的注入脚本异常，不影响本站代码的真实报错。
  const devGuard = `(function(){try{window.addEventListener('error',function(e){try{
var m=(e&&e.message)||'';var f=(e&&e.filename)||'';
if(!f&&m.indexOf('getBoundingClientRect')!==-1){e.preventDefault();}
}catch(_){}},true);}catch(_){}})();`;

  return (
    <html lang="zh-CN" suppressHydrationWarning>
      <head>
        {process.env.NODE_ENV !== "production" ? (
          <script nonce={nonce} dangerouslySetInnerHTML={{ __html: devGuard }} />
        ) : null}
      </head>
      <body className={cls}>
        {/* 主题真值同时写 html 的 class 与 data-theme，由这段带 nonce 的引导脚本完成：
            React 不渲染这两个属性（<html> 加 suppressHydrationWarning 消掉 dev 的
            "Extra attributes" mismatch 警告），后续提交不会改回 SSR 值；html class 让既有
            .dark-theme / .light-theme 变量块自动获得同一真值，JS 被禁用时 CSS 仍可
            退回 body.work-theme。放 body 流里避开 React 19 的 head script hoisting。
            classList 增量更新，不抹掉框架/扩展往 <html> 上加的其它类。 */}
        <script
          nonce={nonce}
          dangerouslySetInnerHTML={{
            __html: `var t=${JSON.stringify(cls)};var h=document.documentElement;h.classList.remove("light-theme","dark-theme","work-theme");h.classList.add(t);h.dataset.theme=t;`,
          }}
        />
        {/* 站点级实体图谱放在 body 流中，与详情页 JSON-LD 同一模式：
            避开 React 19 对 <head> 内联 script 的 hoisting，且 nonce 与响应 CSP 同源。 */}
        <script
          type="application/ld+json"
          nonce={nonce}
          dangerouslySetInnerHTML={{ __html: siteLd }}
        />
        {children}
        <WorkCurtain next={exitNext} />
      </body>
    </html>
  );
}
