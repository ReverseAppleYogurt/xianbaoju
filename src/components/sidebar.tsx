import type { ChannelWithCount } from "@/lib/types";
import { safeColor } from "@/lib/safe-url";
import SideLink from "./side-link";

/**
 * 侧栏只用到这 6 个字段。`description` / `id` / `sort` / `is_active` 不传，
 * 因为侧栏在 layout 里出现于每一页，多余字段会被 RSC flight 逐页重复序列化。
 */
export type SidebarChannel = Pick<
  ChannelWithCount,
  "slug" | "name" | "prefix" | "color" | "grp" | "post_count"
>;

export default function Sidebar({
  channels,
  activeSlug,
}: {
  channels: SidebarChannel[];
  activeSlug?: string;
}) {
  // 还没有内容的频道先不占位置（正在浏览的那个除外，避免点进去左侧高亮消失）
  const visible = channels.filter((c) => Number(c.post_count || 0) > 0 || c.slug === activeSlug);
  const groups: { name: string; items: SidebarChannel[] }[] = [];
  for (const c of visible) {
    const found = groups.find((g) => g.name === c.grp);
    if (found) found.items.push(c);
    else groups.push({ name: c.grp, items: [c] });
  }
  const total = channels.reduce((sum, c) => sum + Number(c.post_count || 0), 0);

  return (
    <aside className="sidebar" id="site-sidebar" aria-label="频道导航">
      <div className="side-group">
        <SideLink href="/" className={`side-link${!activeSlug ? " active" : ""}`}>
          <span className="side-title" style={{ padding: 0 }}>
            <span className="dot" />
          </span>
          全部线报
          <span className="side-count">{total}</span>
        </SideLink>
      </div>

      {groups.map((group) => (
        <div className="side-group" key={group.name}>
          <div className="side-title">
            <span className="dot" />
            {group.name}
          </div>
          {group.items.map((c) => (
            <SideLink
              key={c.slug}
              href={`/c/${c.slug}`}
              className={`side-link${activeSlug === c.slug ? " active" : ""}`}
            >
              <span className="side-avatar" style={{ background: safeColor(c.color) }}>
                {c.prefix}
              </span>
              <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                {c.name}
              </span>
              <span className="side-count">{c.post_count}</span>
            </SideLink>
          ))}
        </div>
      ))}

      <div className="side-group">
        <div className="side-title">
          <span className="dot" />
          更多服务
        </div>
        <SideLink href="/push" className="side-link">
          线报推送
        </SideLink>
        <SideLink href="/subscribe" className="side-link">
          订阅每日精选
        </SideLink>
        <SideLink href="/rss.xml" className="side-link">
          全站 RSS
        </SideLink>
        <SideLink href="/deal-rank" className="side-link">
          最划算排行
        </SideLink>
        <SideLink href="/low-price" className="side-link">
          最低价排行
        </SideLink>
        <SideLink href="/settings/notify" className="side-link">
          推送设置
        </SideLink>
        <SideLink href="/rank/1h" className="side-link">
          热门排行
        </SideLink>
        <SideLink href="/favorites" className="side-link">
          我的收藏
        </SideLink>
        <SideLink href="/nav" className="side-link">
          全部频道
        </SideLink>
        <SideLink href="/about" className="side-link">
          关于本站
        </SideLink>
        <SideLink href="/help" className="side-link">
          使用帮助
        </SideLink>
        {/*
          后台入口刻意不在前台暴露：任何页面都不渲染指向 /admin 的链接。
          后台靠「直接输地址 + 口令」进入，并由 src/proxy.ts 的 ADMIN_ALLOWED_IPS
          白名单收敛来源 IP（白名单之外一律 404），robots.ts 同时 disallow /admin。
        */}
      </div>
    </aside>
  );
}
