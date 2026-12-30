import type { Metadata } from "next";
import Link from "next/link";
import { RETENTION } from "@/lib/data-retention";
import { CONTACT_EMAIL, ICP_NUMBER, ICP_QUERY_URL, LEGAL_ENTITY } from "@/lib/site-config";
import { SITE_CORE_KEYWORDS, pageKeywords } from "@/lib/seo-keywords";

export const metadata: Metadata = {
  title: "隐私政策",
  description: "线报局的隐私政策：我们收集什么、怎么用、保存多久、如何删除。",
  keywords: pageKeywords(
    ["线报局隐私政策", "隐私政策", "个人信息保护", "数据保存期限", "评论删除", "账号注销"],
    SITE_CORE_KEYWORDS.slice(0, 12)
  ),
  alternates: { canonical: "/about/privacy" },
};

export default function PrivacyPage() {
  return (
    <>
      <div className="section-title" style={{ marginTop: 0 }}>
        隐私政策
        <span className="dim" style={{ fontSize: 12, letterSpacing: 0 }}>
          最后更新：2026-12-26
        </span>
      </div>

      <div className="post-body" style={{ paddingTop: 0, fontSize: 14 }}>
        <h2 style={{ fontSize: 15, margin: "20px 0 8px" }}>一、我们收集的信息</h2>
        <p>
          1. 账号信息：你登录时提供的邮箱地址，以及由邮箱前缀生成的昵称。
          <br />
          2. 使用信息：你点击过的线报（已读状态）、收藏的线报。
          <br />
          3. 设备与日志：为保障安全与排查故障，服务器访问日志会记录访问 IP、User-Agent、请求时间。
          <br />
          4. 推送配置：你主动填写的 Bark KEY、ntfy topic、Webhook 地址等。
          <br />
          5. 邮件订阅：你在「订阅每日精选」页提交的邮箱地址、订阅时间、确认与退订时间。
          该邮箱**独立于账号**，仅用于发送每日精选；需点击确认信后才生效（双确认），
          退订后立即停止发送。我们不记录订阅时的 IP 或设备信息。
          <br />
          6. 站内统计：为判断内容效果与运行状况，我们记录页面浏览与出站点击。自本次起 stat_events
          会保存完整来源 IP（ip_full）用于后台安全审计与来源定位，仅后台可见， 与统计明细保留{" "}
          {RETENTION.statEventDays} 天；脱敏 IP 段（如 1.2.3.*）仍保留。
          访客标识仍为周轮换的不可逆摘要，UA 只保留设备/系统/浏览器大类，来源 URL 只保留域名；完整
          UA 与完整来源 URL 不保存。
          <br />
          7. 评论：站内评论可能包含你主动填写的昵称与内容；部分线报的评论由公开渠道汇总展示，
          其中昵称属于第三方公开信息，来源会在详情页标注。
        </p>

        <h2 style={{ fontSize: 15, margin: "20px 0 8px" }}>二、我们如何使用</h2>
        <p>
          仅用于：登录鉴权、同步收藏与已读、发送你订阅的线报推送、安全风控（限流与防刷）、
          统计站点运行状况。我们不会将上述信息用于广告画像，也不会出售给第三方。
        </p>

        <h2 style={{ fontSize: 15, margin: "20px 0 8px" }}>三、Cookie 与本地存储</h2>
        <p>
          我们使用必要的 Cookie 维持登录态与主题偏好，使用 localStorage 记录已读线报。
          这些属于站点正常运行所必需，不使用第三方广告 Cookie。
        </p>

        <h2 style={{ fontSize: 15, margin: "20px 0 8px" }}>四、第三方</h2>
        <p>
          线报内容可能来自公开渠道（如微博、公开线报站），详情页会标注来源并跳转原文；
          跳转后的第三方站点有其独立的隐私政策。若你使用 QQ 或微博登录，我们只接收平台返回的
          唯一标识与公开昵称，用于识别同一账号并建立绑定；我们不会取得或保存你的平台密码。 推送经由
          Bark / ntfy / 钉钉 / 飞书 / 企业微信等服务商投递，相应配置会发送给对应服务商。
        </p>

        <h2 style={{ fontSize: 15, margin: "20px 0 8px" }}>五、保存期限</h2>
        <p>
          账号信息保存至你通过「账号与隐私」页自助删除或按第七节人工申请注销；已读与收藏随账号保存。
          <br />
          访问日志：按服务器日志轮转策略保留，当前为 {RETENTION.accessLogDays} 天。
          <br />
          站内统计明细（浏览/点击事件）：保留 {RETENTION.statEventDays} 天，到期后自动清理。
          站内统计明细含完整来源 IP，保留 {RETENTION.statEventDays} 天，到期随明细清理；
          清理后仅保留不含个人标识的按日汇总数据。
          <br />
          出站点击、推送结果、采集运行等明细：按维护窗口定期清理，目标保留 {
            RETENTION.detailDays
          }{" "}
          天。
          <br />
          备份文件包含上述数据的副本，每日备份并只保留最近 {RETENTION.backupDays} 份（约{" "}
          {RETENTION.backupDays} 天）；删除请求在相关备份轮转后完全生效。
          <br />
          邮件订阅：未确认的订阅记录保留 {RETENTION.emailPendingDays} 天（未点击确认即自动清理）；
          已确认记录在你退订后保留该邮箱地址，仅用于「避免再次向该地址误发」与订阅人数统计，
          不再用于发送邮件；如需彻底删除该地址，可通过下方方式联系我们。
          <br />
          账号导出与删除的操作审计（仅含脱敏邮箱摘要与各表命中行数，不含邮箱原文、IP 或 UA）： 保留{" "}
          {RETENTION.userOpLogDays} 天。
        </p>

        <h2 style={{ fontSize: 15, margin: "20px 0 8px" }}>六、你的权利</h2>
        <p>
          你可以登录后在「账号与隐私」页自助导出或删除账号数据，也可以随时关闭浏览器推送。
          无法自助处理时请通过下方方式联系我们，我们会在 15 个工作日内处理。
        </p>

        <h2 style={{ fontSize: 15, margin: "20px 0 8px" }}>七、联系我们</h2>
        <p>
          {LEGAL_ENTITY ? (
            <>
              运营主体：{LEGAL_ENTITY}
              <br />
            </>
          ) : null}
          {CONTACT_EMAIL ? (
            <>
              联系邮箱：{CONTACT_EMAIL}
              <br />
            </>
          ) : null}
          备案号：
          <a href={ICP_QUERY_URL} target="_blank" rel="nofollow noopener noreferrer">
            {ICP_NUMBER}
          </a>
          <br />
          {!LEGAL_ENTITY && !CONTACT_EMAIL ? (
            <>
              如需行使上述权利，请使用站内
              <Link href="/feedback" style={{ color: "var(--color-primary)" }}>
                留言反馈
              </Link>
              联系我们。
            </>
          ) : null}
        </p>

        <p style={{ marginTop: 18 }}>
          <Link href="/about/terms" style={{ color: "var(--color-primary)" }}>
            查看用户协议 →
          </Link>
        </p>
      </div>
    </>
  );
}
