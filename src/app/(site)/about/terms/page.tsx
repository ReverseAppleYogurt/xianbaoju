import type { Metadata } from "next";
import Link from "next/link";
import { CONTACT_EMAIL, LEGAL_ENTITY } from "@/lib/site-config";
import { SITE_CORE_KEYWORDS, pageKeywords } from "@/lib/seo-keywords";

export const metadata: Metadata = {
  title: "用户协议",
  description: "线报局用户协议：服务内容、内容来源、用户行为规范与免责声明。",
  keywords: pageKeywords(
    ["线报局用户协议", "用户协议", "线报内容来源", "评论规范", "免责声明", "优惠信息说明"],
    SITE_CORE_KEYWORDS.slice(0, 12)
  ),
  alternates: { canonical: "/about/terms" },
};

export default function TermsPage() {
  return (
    <>
      <div className="section-title" style={{ marginTop: 0 }}>
        用户协议
        <span className="dim" style={{ fontSize: 12, letterSpacing: 0 }}>
          最后更新：2026-11-09
        </span>
      </div>

      <div className="post-body" style={{ paddingTop: 0, fontSize: 14 }}>
        <h2 style={{ fontSize: 15, margin: "20px 0 8px" }}>一、服务内容</h2>
        <p>
          线报局（下称“本站”）提供优惠信息聚合、线报检索、收藏与推送服务。
          本站不销售商品、不参与交易，所有购买行为发生在第三方平台。
        </p>

        <h2 style={{ fontSize: 15, margin: "20px 0 8px" }}>二、内容来源与准确性</h2>
        <p>
          线报来自公开渠道采集、合作方提供或用户投稿，经程序清洗与人工抽检后发布。
          价格、库存、券额与活动规则随时可能变化，**以下单页展示为准**；本站不对信息时效性作担保。
        </p>

        <h2 style={{ fontSize: 15, margin: "20px 0 8px" }}>三、用户行为规范</h2>
        <p>
          禁止利用本站发布违法、诈骗、赌博、传销、侵权或含恶意链接的内容；
          禁止批量抓取、绕过限流、攻击站点。违者我们有权删除内容、封禁账号并保留追责权利。
        </p>

        <h2 style={{ fontSize: 15, margin: "20px 0 8px" }}>四、知识产权</h2>
        <p>
          本站的页面设计、程序与整理内容归运营主体所有； 转载的第三方内容版权归原作者，本站以“摘要 +
          来源标注 + 跳转原文”方式呈现。 如权利人认为侵权，请提供权属证明，我们会尽快处理。
        </p>

        <h2 style={{ fontSize: 15, margin: "20px 0 8px" }}>五、免责声明</h2>
        <p>
          因第三方平台规则变更、商品质量问题、物流纠纷产生的损失，由用户与相应平台协商解决，
          本站不承担赔偿责任。因不可抗力或网络故障导致的服务中断，本站不承担责任，但会尽力恢复。
        </p>

        <h2 style={{ fontSize: 15, margin: "20px 0 8px" }}>六、协议变更</h2>
        <p>本站可能更新本协议，更新后在页面公示。继续使用即视为接受变更后的协议。</p>

        <h2 style={{ fontSize: 15, margin: "20px 0 8px" }}>七、联系我们</h2>
        <p>
          {LEGAL_ENTITY ? (
            <>
              运营主体：{LEGAL_ENTITY}
              <br />
            </>
          ) : null}
          {CONTACT_EMAIL ? <>联系邮箱：{CONTACT_EMAIL}</> : null}
          {!LEGAL_ENTITY && !CONTACT_EMAIL ? (
            <>
              如需联系，请使用站内
              <Link href="/feedback" style={{ color: "var(--color-primary)" }}>
                留言反馈
              </Link>
              。
            </>
          ) : null}
        </p>

        <p style={{ marginTop: 18 }}>
          <Link href="/about/privacy" style={{ color: "var(--color-primary)" }}>
            查看隐私政策 →
          </Link>
        </p>
      </div>
    </>
  );
}
