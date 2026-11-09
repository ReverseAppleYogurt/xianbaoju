import type { Metadata, Viewport } from "next";
import { cookies } from "next/headers";
import "./globals.css";
import WorkCurtain from "@/components/work-curtain";
import { OG_IMAGE_URL } from "@/lib/site-config";

const SITE_URL = process.env.NEXT_PUBLIC_SITE_URL || "http://localhost:3000";
// 只接受 https 的自定义分享图；未配置时保持现有 /icon.svg，避免输出无效或外域图片
const OG_IMAGE = /^https:\/\//.test(OG_IMAGE_URL) ? OG_IMAGE_URL : `${SITE_URL}/icon.svg`;

const SITE_TITLE = "线报局 - 实时监控 · AI 精选 · 好价羊毛一网打尽";
const SITE_DESCRIPTION =
  "线报局：全网实时追踪电商活动、红包、好价与羊毛线报，AI 去重精选，支持 Bark / ntfy / 钉钉 / 飞书 推送。";

export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  title: {
    default: SITE_TITLE,
    template: "%s - 线报局",
  },
  description: SITE_DESCRIPTION,
  keywords: ["线报", "羊毛", "好价", "优惠券", "京东", "淘宝", "拼多多", "红包"],
  applicationName: "线报局",
  authors: [{ name: "线报局" }],
  openGraph: {
    type: "website",
    siteName: "线报局",
    title: "线报局 - 全网线报，一局掌握",
    description: "实时线报流 · AI 精选 · 多通道推送",
    locale: "zh_CN",
    images: [{ url: OG_IMAGE }],
  },
  twitter: {
    card: "summary_large_image",
    title: SITE_TITLE,
    description: SITE_DESCRIPTION,
  },
  robots: { index: true, follow: true },
  // canonical 由各页面自行声明，根级声明会污染所有子页
  alternates: { types: { "application/rss+xml": "/rss.xml" } },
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
    <html lang="zh-CN">
      <head>
        {process.env.NODE_ENV !== "production" ? (
          <script dangerouslySetInnerHTML={{ __html: devGuard }} />
        ) : null}
      </head>
      <body className={cls}>
        {children}
        <WorkCurtain />
      </body>
    </html>
  );
}
