import type { Metadata } from "next";
import Link from "next/link";

import { contactChannels, groupQrImageSrc, isSameOriginGroupQr } from "@/lib/contact-channels";
import { imgProxyUrl } from "@/lib/img-proxy";
import {
  CONTACT_EMAIL,
  GROUP_NUMBER,
  GROUP_QR_IMAGE,
  GROUP_QR_URL,
  ICP_NUMBER,
  ICP_QUERY_URL,
  LEGAL_ENTITY,
} from "@/lib/site-config";
import { SITE_CORE_KEYWORDS, pageKeywords } from "@/lib/seo-keywords";

export const metadata: Metadata = {
  title: "关于本站",
  description:
    "线报局是什么、线报来源、免责声明与联系方式。汇总优惠信息、好价羊毛、红包活动与用户评论说明，方便搜索与核实。",
  keywords: pageKeywords(
    [
      "关于线报局",
      "线报来源",
      "优惠信息来源",
      "免责声明",
      "联系方式",
      "友链交换",
      "采集线报",
      "线报内容",
      "用户评论",
    ],
    SITE_CORE_KEYWORDS
  ),
  alternates: { canonical: "/about" },
};

export default function AboutPage() {
  const channels = contactChannels({
    email: CONTACT_EMAIL,
    groupNumber: GROUP_NUMBER,
    groupUrl: GROUP_QR_URL,
  });
  const emailChannel = channels.find((channel) => channel.kind === "email");
  const extraChannels = channels.filter((channel) => channel.kind !== "email");
  // 入群二维码与首页/加群页同口径：同源直出，外链走 /api/img 签名代理
  const groupNumberChannel = channels.find((channel) => channel.kind === "group");
  const qrSource = groupQrImageSrc(GROUP_QR_IMAGE);
  const qrSrc = !qrSource ? null : isSameOriginGroupQr(qrSource) ? qrSource : imgProxyUrl(qrSource);

  return (
    <>
      <div className="section-title" style={{ marginTop: 0 }}>
        关于本站
      </div>

      <div className="post-body" style={{ paddingTop: 0, fontSize: 14 }}>
        <p>
          线报局是一个实时聚合全网优惠信息与羊毛线报的站点。我们把微博博主、豆瓣小组、论坛与电商官方活动里的信息聚合，做清洗、去重、AI
          压缩标题，再用「一行一条」的方式呈现——不点开就能判断值不值得看。
        </p>
        <p>
          每一条线报都有明确的频道前缀（来自哪个源）、平台标签、发布时间与热度，点击后进入详情，可以看到完整攻略与直达链接。
        </p>

        <h2 id="disclaimer" style={{ fontSize: 15, margin: "22px 0 8px" }}>
          免责声明
        </h2>
        <ul style={{ paddingLeft: 18, margin: 0, lineHeight: 1.8 }}>
          <li style={{ marginBottom: 6 }}>
            <strong>信息来源</strong>
            ：本站线报来自公开渠道采集（微博博主、豆瓣小组、论坛、电商官方活动页等）、合作站点的开放接口（如线报酷
            cjx8.com）以及用户投稿，经程序清洗、去重与 AI 标题压缩后发布。转载内容以「摘要 +
            来源标注 +
            跳转原文」方式呈现，压缩后的标题可能与原文表述有差异，请以原文与商家页面为准。
          </li>
          <li style={{ marginBottom: 6 }}>
            <strong>时效与准确性</strong>
            ：优惠信息的价格、库存、券额与活动规则随时可能变化，本站无法逐一实时核验每条线报，不对信息的时效性与准确性作担保，
            <strong>请以下单页实时展示为准</strong>。
          </li>
          <li style={{ marginBottom: 6 }}>
            <strong>不参与交易</strong>
            ：本站不销售任何商品、不代收任何款项，所有购买行为均发生在第三方平台；因商品质量、物流、售后或平台规则变更产生的纠纷，请与对应商家或平台协商解决，本站不承担交易责任。
          </li>
          <li style={{ marginBottom: 6 }}>
            <strong>推广链接与返佣</strong>
            ：站内部分跳转链接为京东、淘宝、拼多多等联盟推广链接，通过此类链接成交后本站可能获得少量佣金，用于维持服务器与开发投入。佣金不会改变你看到的商品价格，信息排序也不以佣金为依据。
          </li>
          <li style={{ marginBottom: 6 }}>
            <strong>用户内容</strong>
            ：评论区与用户投稿内容由网友发布，不代表本站立场；本站不对用户内容作担保，但发现违法违规、诈骗或侵权内容会及时删除并视情况封禁发布者。
          </li>
          <li>
            <strong>侵权处理</strong>
            ：如本站内容侵犯了你的合法权益，请通过下方联系方式提供具体链接与权属证明，核实后我们会尽快删除或断开相关内容。
          </li>
        </ul>

        <h2 id="operator" style={{ fontSize: 15, margin: "22px 0 8px" }}>
          运营主体与备案
        </h2>
        <p>
          {LEGAL_ENTITY ? (
            <>
              运营主体：{LEGAL_ENTITY}
              <br />
            </>
          ) : null}
          ICP 备案号：
          <a href={ICP_QUERY_URL} target="_blank" rel="nofollow noopener noreferrer">
            {ICP_NUMBER}
          </a>
          <br />
          {emailChannel ? (
            <>
              联系邮箱：{emailChannel.value}
              <br />
            </>
          ) : null}
          {!LEGAL_ENTITY && !emailChannel ? (
            <>
              本站为个人运营的信息聚合站点，已通过主管部门 ICP
              备案审核，备案号见上方。如需核实运营方或提出投诉，请通过
              <Link href="/feedback">留言反馈</Link>
              联系我们，我们会尽快回复。本站不对第三方链接的内容与交易承担责任。
            </>
          ) : null}
        </p>

        <h2 id="contact" style={{ fontSize: 15, margin: "22px 0 8px" }}>
          联系我们
        </h2>
        <p>
          反馈与纠错：<Link href="/feedback">留言反馈</Link>
          <br />
          线报交流：<Link href="/about/group">线报交流群</Link>（失效线报第一时间互助）
          <br />
          友链交换：请先在站内上线本站链接，再提交申请。
        </p>
        {extraChannels.length ? (
          <p>
            {extraChannels.map((channel, index) => (
              <span key={channel.kind}>
                {index > 0 ? <br /> : null}
                {channel.label}：
                {channel.href ? (
                  <a
                    href={channel.href}
                    target={channel.kind === "groupLink" ? "_blank" : undefined}
                    rel={channel.kind === "groupLink" ? "nofollow noopener noreferrer" : undefined}
                  >
                    {channel.value}
                  </a>
                ) : (
                  channel.value
                )}
              </span>
            ))}
          </p>
        ) : null}
        {qrSrc ? (
          <div className="share-qr">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={qrSrc} alt="线报局 QQ 群加群二维码" width={160} height={160} loading="lazy" />
            <span>
              手机 QQ 扫一扫进群{groupNumberChannel ? `（群号 ${groupNumberChannel.value}）` : ""}
            </span>
            <Link href="/about/group">查看加群须知 →</Link>
          </div>
        ) : null}

        <h2 id="tech" style={{ fontSize: 15, margin: "22px 0 8px" }}>
          技术说明
        </h2>
        <p>
          本站使用 Next.js 16（App Router / RSC）构建，信息流通过 SSE 实时增量推送，数据层为
          SQLite（WASM 版，便于零依赖部署），生产环境可平滑切换到 PostgreSQL。主题支持默认 / 暗黑 /
          上班伪装三态，快捷键 ⌘/Ctrl + Shift + H。
        </p>
      </div>
    </>
  );
}
