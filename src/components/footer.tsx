import Link from "next/link";
import { contactChannels, groupQrImageSrc, isGroupNumber } from "@/lib/contact-channels";
import {
  CONTACT_EMAIL,
  GROUP_NUMBER,
  GROUP_QR_IMAGE,
  GROUP_QR_URL,
  ICP_NUMBER,
  ICP_QUERY_URL,
  LEGAL_ENTITY,
  MPS_QUERY_URL,
  MPS_RECORD_NUMBER,
  SITE_NAME,
} from "@/lib/site-config";

export default function Footer() {
  const channels = contactChannels({
    email: CONTACT_EMAIL,
    groupNumber: GROUP_NUMBER,
    groupUrl: GROUP_QR_URL,
  });
  // 群号或站内/代理二维码已足以进群；群外链只用于判定入口，绝不直接输出到页脚
  const hasGroupEntry = Boolean(
    groupQrImageSrc(GROUP_QR_IMAGE) ||
    isGroupNumber(GROUP_NUMBER) ||
    channels.some((channel) => channel.kind === "groupLink")
  );
  const displayChannels = channels.filter((channel) => channel.kind !== "groupLink");

  return (
    <footer className="footer">
      <div className="footer-inner">
        <div className="footer-note">
          <div style={{ color: "var(--color-text-secondary)", marginBottom: 6 }}>
            <strong style={{ letterSpacing: 2 }}>{SITE_NAME}</strong>
            <span className="dim"> · 全网线报，一局掌握</span>
          </div>
          {displayChannels.length || hasGroupEntry ? (
            <div style={{ color: "var(--color-text-secondary)", marginBottom: 6 }}>
              {displayChannels.map((channel, index) => (
                <span key={channel.kind}>
                  {index > 0 ? " · " : ""}
                  {channel.label}：
                  {channel.href ? <a href={channel.href}>{channel.value}</a> : channel.value}
                </span>
              ))}
              {hasGroupEntry ? (
                <span>
                  {displayChannels.length ? " · " : ""}
                  <Link href="/about/group">扫码进群</Link>
                </span>
              ) : null}
            </div>
          ) : null}
          本站线报由程序采集与人工整理，价格与库存随时间变化，请以下单页为准。
          <br />
          <a href={ICP_QUERY_URL} target="_blank" rel="nofollow noopener noreferrer">
            ICP 备案：{ICP_NUMBER}
          </a>
          {" · "}
          <a href={MPS_QUERY_URL} target="_blank" rel="nofollow noopener noreferrer">
            {MPS_RECORD_NUMBER}
          </a>
          {" · "}
          {LEGAL_ENTITY ? `运营主体：${LEGAL_ENTITY} · ` : ""}© 2026 {SITE_NAME} All Rights Reserved
        </div>
        <div className="footer-links">
          <Link href="/subscribe" style={{ fontWeight: 600 }}>
            订阅每日精选
          </Link>
          <Link href="/about">关于本站</Link>
          <Link href="/feedback">问题反馈</Link>
          <Link href="/huodong">红包活动</Link>
          <Link href="/app">安装到桌面</Link>
          <Link href="/friend">友情链接</Link>
          <Link href="/about/privacy">隐私政策</Link>
          <Link href="/about/terms">用户协议</Link>
          <Link href="/about#disclaimer">免责声明</Link>
          <Link href="/settings/notify">推送设置</Link>
          <Link href="/help">使用帮助</Link>
          <Link href="/push">推送配置</Link>
          <Link href="/nav">全部频道</Link>
          <Link href="/deal-rank">最划算排行</Link>
          <Link href="/low-price">最低价排行</Link>
          <a href="/rss.xml">RSS</a>
          <a href="/sitemap.xml">站点地图</a>
        </div>
      </div>
    </footer>
  );
}
