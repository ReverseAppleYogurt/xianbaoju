import type { Metadata } from "next";
import { FRIEND_LINKS } from "@/lib/site-config";
import { SITE_CORE_KEYWORDS, pageKeywords } from "@/lib/seo-keywords";
import { safeExternalHref } from "@/lib/safe-url";

export const metadata: Metadata = {
  title: "友情链接",
  description: "线报局的友情链接与友链申请说明，欢迎线报、羊毛、优惠券与好价类站点互换友链。",
  keywords: pageKeywords(
    ["友情链接", "友链申请", "友链交换", "线报站友链", "优惠信息", "羊毛线报"],
    SITE_CORE_KEYWORDS
  ),
  alternates: { canonical: "/friend" },
};

export default function FriendPage() {
  return (
    <>
      <h1 className="sr-only">友情链接</h1>

      <div className="section-title" style={{ marginTop: 0 }}>
        友情链接
        <span className="dim" style={{ fontSize: 12, letterSpacing: 0 }}>
          互通有无，长期有效
        </span>
      </div>

      {FRIEND_LINKS.length === 0 ? (
        <div
          className="panel"
          style={{
            padding: "16px 18px",
            marginBottom: 18,
            fontSize: 13,
            color: "var(--color-text-secondary)",
          }}
        >
          暂无友情链接。
        </div>
      ) : (
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fill,minmax(220px,1fr))",
            gap: 12,
            marginBottom: 18,
          }}
        >
          {FRIEND_LINKS.map((link) => (
            <a
              key={link.url}
              className="panel"
              href={safeExternalHref(link.url) ?? "#"}
              target="_blank"
              rel="nofollow noopener noreferrer"
              style={{ padding: "14px 16px", display: "block", textDecoration: "none" }}
            >
              <div style={{ fontSize: 13, fontWeight: 500, marginBottom: 6 }}>{link.name}</div>
              <div
                style={{
                  fontSize: 12,
                  lineHeight: 1.7,
                  color: "var(--color-text-secondary)",
                }}
              >
                {link.desc}
              </div>
              <div
                style={{
                  fontSize: 11,
                  marginTop: 8,
                  color: "var(--color-text-tertiary)",
                }}
              >
                {link.url.replace(/^https?:\/\//, "")}
              </div>
            </a>
          ))}
        </div>
      )}

      <div className="panel" style={{ padding: "16px 18px" }}>
        <h2 style={{ fontSize: 14, margin: "0 0 8px" }}>申请友链</h2>
        <p
          style={{
            margin: 0,
            fontSize: 13,
            lineHeight: 1.9,
            color: "var(--color-text-secondary)",
          }}
        >
          请先在站内上线本站链接（名称：线报局，网址：本站首页），再提供你的
          <b> 名称 / 网址 / 一句话描述</b>。要求站点内容合法、可正常访问、不含弹窗与诱导下载。
          <br />
          提交方式见<a href="/about#contact">关于本站 · 联系我们</a>，我们会在一周内回复是否收录。
        </p>
      </div>
    </>
  );
}
