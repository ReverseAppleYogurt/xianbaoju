import { getChannels, getStats } from "@/lib/queries";

export const dynamic = "force-dynamic";

const SITE = process.env.NEXT_PUBLIC_SITE_URL || "http://localhost:3000";

export async function GET() {
  const [channels, stats] = await Promise.all([getChannels(), getStats()]);

  const text = `# 线报局

> 实时聚合全网优惠、羊毛、红包与好价线报。每条线报包含频道来源、平台、价格与原文链接，
> 内容由程序采集 + AI 压缩标题 + 相似度去重后发布，价格与库存以下单页为准。

站点：${SITE}
当前已发布：${stats.posts} 条

## 主要页面
- ${SITE}/ ：全部线报（SSE 实时增量）
- ${SITE}/rank/1h ：一小时排行（另有 /rank/3h、/rank/6h）
- ${SITE}/nav ：全部频道
- ${SITE}/push ：推送配置说明
- ${SITE}/about ：关于与免责声明
- ${SITE}/rss.xml ：全站 RSS

## 频道
${channels
  .map((c) => `- ${c.name}（前缀「${c.prefix}」）：${SITE}/c/${c.slug} · ${c.post_count} 条`)
  .join("\n")}

## 使用建议
- 引用单条线报时，请保留原文链接（${SITE}/p/{id}）与来源名称。
- 价格、券额具有时效性，请标注抓取时间。
- 不要将本站内容用于自动化转售或批量再分发。
`;

  return new Response(text, {
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "public, max-age=600",
    },
  });
}
