import type { Metadata } from "next";
import Link from "next/link";
import { safeExternalHref } from "@/lib/safe-url";
import { GROUP_NUMBER, GROUP_QR_URL } from "@/lib/site-config";

export const metadata: Metadata = {
  title: "线报交流群",
  description: "线报局官方交流群：第一时间收到漏网线报、反馈失效线报、交流凑单技巧。",
  alternates: { canonical: "/about/group" },
  robots: { index: false },
};

export default function AboutGroupPage() {
  const qrHref = safeExternalHref(GROUP_QR_URL);
  const hasGroup = Boolean(GROUP_NUMBER || qrHref);

  return (
    <>
      <h1 className="sr-only">线报交流群</h1>

      <div className="section-title" style={{ marginTop: 0 }}>
        线报交流群
      </div>

      <div className="post-body" style={{ paddingTop: 0, fontSize: 14 }}>
        <p>
          加入交流群，你可以：第一时间收到漏网线报；反馈已失效的线报，帮大家避坑；和其他网友交流凑单、叠加优惠的技巧。
        </p>
      </div>

      {hasGroup ? (
        <div
          className="panel"
          style={{ padding: "16px 18px", marginBottom: 18, textAlign: "center" }}
        >
          {GROUP_NUMBER ? (
            <div style={{ fontSize: 13, marginBottom: 12 }}>群号：{GROUP_NUMBER}</div>
          ) : null}
          {qrHref ? (
            <p style={{ fontSize: 13 }}>
              <a
                href={qrHref}
                target="_blank"
                rel="nofollow noopener noreferrer"
                style={{ color: "var(--color-primary)" }}
              >
                查看群二维码 →
              </a>
            </p>
          ) : null}
        </div>
      ) : (
        <div
          className="panel"
          style={{
            padding: "16px 18px",
            marginBottom: 18,
            fontSize: 13,
            color: "var(--color-text-secondary)",
          }}
        >
          交流群暂未开放，可通过站内
          <Link href="/feedback" style={{ color: "var(--color-primary)" }}>
            留言反馈
          </Link>
          联系我们。
        </div>
      )}

      <div className="panel" style={{ padding: "16px 18px" }}>
        <h2 style={{ fontSize: 14, margin: "0 0 8px" }}>加群须知</h2>
        <ul style={{ paddingLeft: 20, margin: 0, fontSize: 13, lineHeight: 1.9 }}>
          <li>禁止发布任何广告、拉人、导流信息，违者移出。</li>
          <li>线报时效性强，一切以站内发布的信息为准，群内消息仅供参考。</li>
          <li>文明交流，互相帮助，不讨论与线报无关的话题。</li>
        </ul>
      </div>
    </>
  );
}
