import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "线报交流群",
  description: "线报局官方交流群：第一时间收到漏网线报、反馈失效线报、交流凑单技巧。",
  alternates: { canonical: "/about/group" },
  robots: { index: false },
};

export default function AboutGroupPage() {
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

      {/* 上线前替换为真实群号与二维码图片 */}
      <div className="panel" style={{ padding: "16px 18px", marginBottom: 18 }}>
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fill,minmax(220px,1fr))",
            gap: 16,
          }}
        >
          <div style={{ textAlign: "center" }}>
            <div style={{ fontSize: 13, fontWeight: 500, marginBottom: 6 }}>线报局 · 主群</div>
            <div
              style={{
                fontSize: 12,
                color: "var(--color-text-secondary)",
                marginBottom: 12,
              }}
            >
              群号：待补充
            </div>
            <div
              style={{
                width: 160,
                height: 160,
                margin: "0 auto",
                background: "var(--bg-tertiary)",
                display: "grid",
                placeItems: "center",
                fontSize: 12,
                color: "var(--color-text-tertiary)",
              }}
            >
              二维码待补
            </div>
          </div>
          <div style={{ textAlign: "center" }}>
            <div style={{ fontSize: 13, fontWeight: 500, marginBottom: 6 }}>线报局 · 交流群</div>
            <div
              style={{
                fontSize: 12,
                color: "var(--color-text-secondary)",
                marginBottom: 12,
              }}
            >
              群号：待补充
            </div>
            <div
              style={{
                width: 160,
                height: 160,
                margin: "0 auto",
                background: "var(--bg-tertiary)",
                display: "grid",
                placeItems: "center",
                fontSize: 12,
                color: "var(--color-text-tertiary)",
              }}
            >
              二维码待补
            </div>
          </div>
        </div>
      </div>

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
