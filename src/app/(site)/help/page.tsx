import type { Metadata } from "next";
import Link from "next/link";

import { SITE_CORE_KEYWORDS, pageKeywords } from "@/lib/seo-keywords";

export const metadata: Metadata = {
  title: "使用帮助",
  description:
    "线报局用户操作指引：开启和关闭浏览器推送、设置推送规则、收藏与足迹、邮件订阅、账号隐私与反馈；含关键词规则、活动时间与评论内容说明。",
  keywords: pageKeywords(
    [
      "使用帮助",
      "推送设置",
      "浏览器推送",
      "关键词规则",
      "收藏与足迹",
      "邮件订阅",
      "RSS订阅",
      "常见问题",
      "推送通知",
    ],
    SITE_CORE_KEYWORDS
  ),
  alternates: { canonical: "/help" },
};

const ENTRIES = [
  { href: "/settings/notify", label: "推送设置", hint: "开启 / 关闭推送、配置规则" },
  { href: "/push", label: "推送方式说明", hint: "Web Push、Bark、ntfy 等" },
  { href: "/subscribe", label: "订阅每日精选", hint: "每天一封邮件，随时退订" },
  { href: "/settings/account", label: "账号与隐私", hint: "导出 / 删除个人数据" },
];

function Steps({ items }: { items: string[] }) {
  return (
    <ol
      style={{
        paddingLeft: 18,
        margin: 0,
        color: "var(--color-text-secondary)",
        fontSize: 13,
        lineHeight: 1.9,
      }}
    >
      {items.map((item) => (
        <li key={item} style={{ marginBottom: 4 }}>
          {item}
        </li>
      ))}
    </ol>
  );
}

export default function HelpPage() {
  return (
    <>
      <h1 className="sr-only">使用帮助</h1>
      <div className="section-title" style={{ marginTop: 0 }}>
        使用帮助
        <span className="dim" style={{ fontSize: 12, letterSpacing: 0 }}>
          常用操作一页看完
        </span>
      </div>

      <div className="panel" style={{ padding: 18, marginBottom: 16 }}>
        <h2 style={{ fontSize: 14, marginBottom: 8 }}>最常找：推送设置在哪里</h2>
        <p style={{ margin: "0 0 12px", fontSize: 13, color: "var(--color-text-secondary)" }}>
          推送设置页是 <code className="mono">/settings/notify</code>
          。顶部导航的「帮助」、侧栏和页脚都有入口， 不必再去各个页面里翻按钮。
        </p>
        <Steps
          items={[
            "顶部导航「帮助」→ 本页 → 点「推送设置」；也可以直接打开 /settings/notify。",
            "未登录时会先跳到登录页，登录成功后自动回到推送设置。",
            "规则需要登录才能跨设备保存；浏览器推送本身按设备生效，换设备要重新开启。",
          ]}
        />
        <div style={{ display: "flex", gap: 10, flexWrap: "wrap", marginTop: 14 }}>
          {ENTRIES.map((entry) => (
            <Link key={entry.href} className="btn" href={entry.href} title={entry.hint}>
              {entry.label}
            </Link>
          ))}
        </div>
      </div>

      <div className="panel" style={{ padding: 18, marginBottom: 16 }}>
        <h2 style={{ fontSize: 14, marginBottom: 8 }}>浏览器推送怎么开、怎么关</h2>
        <Steps
          items={[
            "开启：在推送设置页点「开启浏览器推送」，浏览器询问通知权限时选「允许」。",
            "筛选：添加关键词或频道，可填最低价；多条规则是「或」的关系，命中任意一条就推。",
            "免打扰与合并：在推送设置页的「免打扰与同类消息合并」面板设置免打扰时段（quietStart/quietEnd，按站点时区，跨零点可用）与合并窗口（mergeWindowSec，窗口内同通道/本设备相似标题只推第一条）；被静默跳过的线报不产生成功推送记录；后台点「测试」不受免打扰/合并限制（测试必达）。",
            "暂停与删除不同：多条规则是「或」的关系，暂停单条只是该条不再命中；要全部静默需暂停全部规则或点「关闭浏览器推送」。点「删除」只是去掉过滤，删光最后一条会变成「收到全部新线报」。",
            "频道页的「订阅本频道」等于添加一条频道规则；再点「已订阅 · 取消」会删除这条规则，最后一条被删时同样恢复全量。",
            "停止：点「关闭浏览器推送」，本机订阅和服务端记录都会清掉；其他浏览器或设备要各点一次。",
          ]}
        />
      </div>

      <div className="panel" style={{ padding: 18, marginBottom: 16 }}>
        <h2 style={{ fontSize: 14, marginBottom: 8 }}>邮件、RSS 与站长通道</h2>
        <p
          style={{ margin: 0, fontSize: 13, color: "var(--color-text-secondary)", lineHeight: 1.9 }}
        >
          <Link href="/subscribe">订阅每日精选</Link>
          ：填邮箱并点确认邮件里的链接，每天收到一封；不想看了点邮件底部退订，不需要登录。
          <br />
          <Link href="/rss.xml">RSS</Link>
          ：复制到阅读器即可，不依赖浏览器权限。
          <br />
          Bark / ntfy / 钉钉 / 飞书 /
          企业微信属于站长级通道，凭据由站长在后台配置，用户侧规则管不到； 详见{" "}
          <Link href="/push">推送方式说明</Link>。
        </p>
      </div>

      <div className="panel" style={{ padding: 18, marginBottom: 16 }}>
        <h2 style={{ fontSize: 14, marginBottom: 8 }}>收藏、足迹与账号</h2>
        <Steps
          items={[
            "收藏：在线报详情页点「☆ 收藏」，再点「★ 已收藏」取消；在顶部「我的收藏」查看。",
            "浏览足迹：登录后顶部会出现「浏览足迹」，按最近一次打开详情页倒序显示。",
            "账号与隐私：在 /settings/account 导出个人数据或永久删除账号；删除需输入当前邮箱确认，邮件订阅默认保留，可勾选一并删除。",
          ]}
        />
      </div>

      <div className="panel" style={{ padding: 18, marginBottom: 16 }}>
        <h2 style={{ fontSize: 14, marginBottom: 8 }}>其他常用操作</h2>
        <p
          style={{ margin: 0, fontSize: 13, color: "var(--color-text-secondary)", lineHeight: 1.9 }}
        >
          <Link href="/app">安装到桌面</Link>
          ：Chrome / Edge 用地址栏安装图标，iOS 用 Safari「分享 → 添加到主屏幕」。
          <br />
          主题：点顶部「主题」切换；上班模式可用 Ctrl/⌘ + Shift + H，按 Esc 退出。
          <br />
          线报失效、活动结束或功能建议：点 <Link href="/feedback">留言反馈</Link>。
        </p>
      </div>

      <div className="panel" style={{ padding: 18 }}>
        <h2 style={{ fontSize: 14, marginBottom: 8 }}>常见问题</h2>
        <p
          style={{ margin: 0, fontSize: 13, color: "var(--color-text-secondary)", lineHeight: 1.9 }}
        >
          <strong>删了频道为什么还在推？</strong>
          删除规则只是取消过滤，没有规则时默认收全部。多条规则是「或」的关系，暂停单条只是该条不再命中，想暂时不收需暂停全部规则，想彻底停请点「关闭浏览器推送」。
          <br />
          <strong>收不到推送？</strong>
          先确认已开启并允许浏览器通知、规则没有把当前线报过滤掉，也没有落在免打扰时段或被同类消息合并；Bark
          / ntfy / 群机器人需要站长配置； iOS 需 16.4 以上并从主屏图标打开。
          <br />
          <strong>换手机或浏览器还要重设吗？</strong>
          订阅按设备保存，需要重新开启；规则绑定账号，登录后自动带回。
        </p>
      </div>
    </>
  );
}
