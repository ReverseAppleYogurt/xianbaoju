import type { Metadata } from "next";
import Link from "next/link";
import { contactChannels, groupQrImageSrc, isSameOriginGroupQr } from "@/lib/contact-channels";
import { imgProxyUrl } from "@/lib/img-proxy";
import { CONTACT_EMAIL, GROUP_NUMBER, GROUP_QR_IMAGE, GROUP_QR_URL } from "@/lib/site-config";

// 二维码走 /api/img 签名代理：签名必须在请求期用运行时密钥生成，
// 若被静态化会在 build 期固化，重启换密钥后图片 403 破图（与详情页同口径）。
export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "线报交流群",
  description: "线报局官方交流群：第一时间收到漏网线报、反馈失效线报、交流凑单技巧。",
  alternates: { canonical: "/about/group" },
  robots: { index: false },
};

export default function AboutGroupPage() {
  const channels = contactChannels({
    email: CONTACT_EMAIL,
    groupNumber: GROUP_NUMBER,
    groupUrl: GROUP_QR_URL,
  });
  const groupNumberChannel = channels.find((channel) => channel.kind === "group");
  const groupLinkChannel = channels.find((channel) => channel.kind === "groupLink");
  const groupLinkHref = groupLinkChannel?.href;
  const emailChannel = channels.find((channel) => channel.kind === "email");
  const qrSource = groupQrImageSrc(GROUP_QR_IMAGE);
  const qrSrc = !qrSource ? null : isSameOriginGroupQr(qrSource) ? qrSource : imgProxyUrl(qrSource);
  const hasGroup = Boolean(groupNumberChannel || groupLinkHref || qrSrc);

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
          {qrSrc ? (
            <div style={{ marginBottom: 14 }}>
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={qrSrc}
                alt="线报局 QQ 群加群二维码"
                width={240}
                height={240}
                style={{
                  display: "block",
                  width: 240,
                  height: 240,
                  maxWidth: "100%",
                  margin: "0 auto",
                  objectFit: "contain",
                  borderRadius: 8,
                }}
              />
              <div style={{ fontSize: 12, color: "var(--color-text-secondary)", marginTop: 8 }}>
                用手机 QQ 扫一扫加群
              </div>
            </div>
          ) : null}
          {groupNumberChannel ? (
            <div style={{ fontSize: 13, marginBottom: 12 }}>QQ群号：{groupNumberChannel.value}</div>
          ) : null}
          {groupLinkHref ? (
            <p style={{ fontSize: 13 }}>
              <a
                href={groupLinkHref}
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

      {emailChannel?.href ? (
        <p style={{ fontSize: 13, marginBottom: 18 }}>
          联系邮箱：
          <a href={emailChannel.href} style={{ color: "var(--color-primary)" }}>
            {emailChannel.value}
          </a>
        </p>
      ) : null}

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
