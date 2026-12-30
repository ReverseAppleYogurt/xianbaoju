import type { MetadataRoute } from "next";

export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "线报局",
    short_name: "线报局",
    description:
      "全网实时追踪优惠信息、线报、羊毛、好价、优惠券与红包活动：AI 精选，活动口令、活动时间与用户评论可检索，一条不漏。",
    lang: "zh-CN",
    start_url: "/?source=pwa",
    scope: "/",
    display: "standalone",
    orientation: "portrait",
    background_color: "#ffffff",
    theme_color: "#ffffff",
    categories: ["shopping", "lifestyle"],
    icons: [{ src: "/icon.svg", sizes: "any", type: "image/svg+xml", purpose: "any" }],
    // 长按桌面图标可直接跳到常用入口（安卓 Chrome / 桌面 Edge 支持）
    shortcuts: [
      { name: "最新线报", url: "/", description: "回到信息流首页" },
      { name: "热门排行", url: "/rank/1h", description: "一小时热度榜" },
      { name: "红包活动", url: "/huodong", description: "各平台红包与活动" },
    ],
  };
}
