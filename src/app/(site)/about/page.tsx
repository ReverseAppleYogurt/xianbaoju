import fs from "node:fs";
import path from "node:path";

import type { Metadata } from "next";
import Link from "next/link";

import { parseChangelog, type ChangelogEntry } from "../../../lib/changelog";
import { contactChannels } from "@/lib/contact-channels";
import {
  CONTACT_EMAIL,
  GROUP_NUMBER,
  GROUP_QR_URL,
  ICP_NUMBER,
  ICP_QUERY_URL,
  LEGAL_ENTITY,
} from "@/lib/site-config";

export const metadata: Metadata = {
  title: "关于本站",
  description: "线报局是什么、线报来源、免责声明与联系方式。",
  alternates: { canonical: "/about" },
};

function readChangelog(): ChangelogEntry[] {
  // 本页是静态渲染，build 期读 CHANGELOG.md 自动生成最新简介；读失败就返回空数组，
  // 页面直接隐藏该区块，不再显示「详见项目 CHANGELOG.md」这类让用户自己去找的文案。
  try {
    const raw = fs.readFileSync(path.join(process.cwd(), "CHANGELOG.md"), "utf8");
    return parseChangelog(raw);
  } catch {
    return [];
  }
}

export default function AboutPage() {
  const channels = contactChannels({
    email: CONTACT_EMAIL,
    groupNumber: GROUP_NUMBER,
    groupUrl: GROUP_QR_URL,
  });
  const emailChannel = channels.find((channel) => channel.kind === "email");
  const extraChannels = channels.filter((channel) => channel.kind !== "email");

  return (
    <>
      <div className="section-title" style={{ marginTop: 0 }}>
        关于本站
      </div>

      <div className="post-body" style={{ paddingTop: 0, fontSize: 14 }}>
        <p>
          线报局是一个实时聚合全网优惠信息与羊毛线报的站点。我们把微博博主、豆瓣小组、论坛与电商官方活动里的信息抓取回来，做清洗、去重、AI
          压缩标题，再用「一行一条」的方式呈现——不点开就能判断值不值得看。
        </p>
        <p>
          每一条线报都有明确的频道前缀（来自哪个源）、平台标签、发布时间与热度，点击后进入详情，可以看到完整攻略与直达链接。
        </p>

        <h2 id="disclaimer" style={{ fontSize: 15, margin: "22px 0 8px" }}>
          免责声明
        </h2>
        <p>
          本站线报均来自公开渠道或用户投稿，价格、库存、活动规则以商家页面为准。本站不售卖任何商品，不承担交易纠纷责任；涉及第三方平台的活动请自行判断风险。
        </p>
        <p>如内容侵犯了你的权益，请通过下方联系方式提供链接与权属证明，我们会尽快处理。</p>

        {/* cps-disclosure:start */}
        <h2 id="cps-disclosure" style={{ fontSize: 15, margin: "22px 0 8px" }}>
          推广链接与佣金说明
        </h2>
        <p>
          本站部分链接（活动入口、推广位、商品按钮）为电商联盟推广链接，包含京东联盟、多多进宝、淘宝联盟等。通过这些链接产生的符合条件的订单，本站可能获得平台佣金；佣金不额外增加你的购买价格，也不作为线报排序依据。价格、库存、活动规则以商家页面为准，交易纠纷由平台与商家处理。
        </p>
        {/* cps-disclosure:end */}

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

        <h2 id="tech" style={{ fontSize: 15, margin: "22px 0 8px" }}>
          技术说明
        </h2>
        <p>
          本站使用 Next.js 16（App Router / RSC）构建，信息流通过 SSE 实时增量推送，数据层为
          SQLite（WASM 版，便于零依赖部署），生产环境可平滑切换到 PostgreSQL。主题支持默认 / 暗黑 /
          上班伪装三态，快捷键 ⌘/Ctrl + Shift + H。
        </p>

        <h2 id="changelog" style={{ fontSize: 15, margin: "22px 0 8px" }}>
          最近更新
        </h2>
        {(() => {
          const [latest] = readChangelog();
          if (!latest) return null;
          return (
            <div style={{ marginBottom: 4 }}>
              <h3 style={{ fontSize: 14, margin: "0 0 6px" }}>{latest.title}</h3>
              <ul style={{ paddingLeft: 20, margin: 0 }}>
                {latest.items.map((item, index) => (
                  <li key={index} style={{ color: "var(--color-text-secondary)", lineHeight: 1.8 }}>
                    {item}
                  </li>
                ))}
              </ul>
            </div>
          );
        })()}
      </div>
    </>
  );
}
