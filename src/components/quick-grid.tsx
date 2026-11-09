import Link from "next/link";
import type { Activity } from "@/lib/types";
import { safeColor, safeExternalHref } from "@/lib/safe-url";

export default function QuickGrid({ activities }: { activities: Activity[] }) {
  const tiles = [
    ...activities.map((a) => ({
      prefix: a.title.slice(0, 1),
      label: a.platform === "京东" ? "京东超红" : a.platform === "淘宝" ? "淘宝超红" : "百亿补贴",
      href: safeExternalHref(a.url) ?? "#",
      color: safeColor(a.color),
      external: true,
    })),
    { prefix: "榜", label: "一小时排行", href: "/rank/1h", color: "#c0362c", external: false },
    { prefix: "推", label: "线报推送", href: "/push", color: "#2e4a6b", external: false },
    { prefix: "全", label: "更多频道", href: "/nav", color: "#8c8578", external: false },
  ].slice(0, 6);

  return (
    <div className="quick-grid">
      {tiles.map((t) =>
        t.external ? (
          <a
            key={t.label}
            className="quick-item"
            href={t.href}
            target="_blank"
            rel="nofollow noopener noreferrer"
          >
            <b style={{ background: t.color }}>{t.prefix}</b>
            {t.label}
          </a>
        ) : (
          <Link key={t.label} className="quick-item" href={t.href}>
            <b style={{ background: t.color }}>{t.prefix}</b>
            {t.label}
          </Link>
        )
      )}
    </div>
  );
}
