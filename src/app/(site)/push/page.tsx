import type { Metadata } from "next";
import Link from "next/link";

import { SITE_CORE_KEYWORDS, pageKeywords } from "@/lib/seo-keywords";

export const metadata: Metadata = {
  title: "线报推送",
  description:
    "线报局推送配置文档：每日精选邮件、Web Push、Bark、ntfy、钉钉、飞书、企业微信的适用平台、准备工作与配置步骤，支持按线报、优惠、红包关键词与频道推送通知。",
  keywords: pageKeywords(
    [
      "线报推送",
      "推送配置",
      "Web Push",
      "Bark",
      "ntfy",
      "钉钉机器人",
      "飞书机器人",
      "企业微信",
      "每日精选邮件",
      "推送通知",
      "微信推送",
      "QQ推送",
      "QQ群",
    ],
    SITE_CORE_KEYWORDS
  ),
  alternates: { canonical: "/push" },
};

const SUPPORT_QQ_GROUP = "1070858812";
const CONTACT_QQ = "2045739951";

type Channel = {
  id: string;
  name: string;
  badge: string;
  platforms: string;
  prep: string;
  steps: string[];
  notes: string[];
};

const CHANNELS: Channel[] = [
  {
    id: "webpush",
    name: "Web Push（浏览器）",
    badge: "推荐 · 站内最省事",
    platforms: "桌面 Chrome / Edge / Firefox，安卓 Chrome；iPhone / iPad 需 iOS 16.4 及以上。",
    prep: "不需要注册，也不用填任何密钥；只要浏览器支持 Web Push（服务端 VAPID 由站长配置好）。",
    steps: [
      "注意：Web Push 要求 HTTPS，请用 https 域名打开本站；纯 HTTP 页面浏览器会拒绝订阅。",
      "用支持推送的浏览器打开本站，进入「推送设置」页（/settings/notify），顶部「帮助」和页脚也有直达入口。",
      "点「开启浏览器推送」，浏览器弹出通知权限时选「允许」。",
      "iPhone / iPad：先在 Safari 里点「分享 → 添加到主屏幕」，再从主屏幕图标打开本站。",
    ],
    notes: [
      "订阅只对当前浏览器 + 当前设备生效，换设备或换浏览器要重新订阅。",
      "清理浏览器数据、无痕模式、部分国产浏览器会丢订阅。",
      "不想收了：在「推送设置」页点「关闭浏览器推送」，会同时取消本机订阅并删除服务端记录；若服务端记录归属其它账号或网络失败，会出现提示，此时需联系站长清理。",
      "iOS 16.4 以下收不到 Web Push。",
    ],
  },
  {
    id: "bark",
    name: "Bark（iOS）",
    badge: "推荐 · iOS 首选",
    platforms: "iPhone / iPad。",
    prep: "装好 Bark 后拿到的设备 KEY，形如 https://api.day.app/xxxxxxxx 里的最后一段；可选自建服务器地址。",
    steps: [
      "在 App Store 搜索「Bark」并安装。",
      "打开 App，首页会显示一条推送地址，复制下来，其中 xxxxxxxx 部分就是你的 KEY。",
      "把 KEY（以及自建服务器地址，如果不用官方 api.day.app）私下发给站长。",
      "站长在后台新增 bark 通道并点「测试」，手机弹出通知即成功。",
    ],
    notes: [
      "KEY 等于推送权限，别发到公开群或截图里；泄露后可在 App 内重置。",
      "官方服务器是 https://api.day.app，站长也可以在后台改成自建地址。",
      "收不到先检查系统「设置 → Bark → 通知」是否允许，以及专注模式是否拦截。",
    ],
  },
  {
    id: "ntfy",
    name: "ntfy（跨平台）",
    badge: "推荐 · 安卓首选",
    platforms: "安卓、iOS、Windows / macOS / Linux 桌面端与网页版。",
    prep: "一个自定义 topic 名，例如 zhxb_你的昵称；可选自建 ntfy 服务器。",
    steps: [
      "安装 ntfy App（Google Play / App Store），或直接打开 ntfy.sh 网页版。",
      "在 App 里点「+」订阅一个 topic，名字自己起，例如 zhxb_abc123。",
      "把 topic 名（以及自建服务器地址，如果不用官方 ntfy.sh）私下发给站长。",
      "站长在后台新增 ntfy 通道并点「测试」，设备收到通知即成功。",
    ],
    notes: [
      "公共 ntfy.sh 上的 topic 不是私密的：知道名字的人都能往里发消息，别用手机号、真实姓名。",
      "iOS 版 ntfy 需要在 App 内允许通知。",
      "官方服务器是 https://ntfy.sh，站长也可以在后台改成自建地址。",
    ],
  },
  {
    id: "dingtalk",
    name: "钉钉群机器人",
    badge: "备选 · 团队群",
    platforms: "钉钉群，手机端与桌面端都能收。",
    prep: "群机器人的 Webhook 地址，形如 https://oapi.dingtalk.com/robot/send?access_token=...。",
    steps: [
      "电脑端钉钉打开目标群 → 群设置 → 机器人 → 添加机器人 → 自定义（通过 Webhook 接入）。",
      "安全设置勾选「自定义关键词」，填一个会出现在推送标题或正文里的词；本站暂未实现加签，勾「加签」会发不出去。若勾选「自定义关键词」，关键词需出现在推送内容中；后台点「测试」时会把通道配置的 keywords 一并放入测试文案以便验证。",
      "复制生成的 Webhook 地址，私下发给站长。",
      "站长在后台新增 dingtalk 通道并点「测试」，群里出现消息即成功。",
    ],
    notes: [
      "只支持 Webhook 方式；@所有人 与加签校验都还没做。",
      "机器人被移出群或重置 token 后地址会失效，需要重新复制。",
      "推送格式为 markdown：标题、正文和「查看线报」链接。",
    ],
  },
  {
    id: "feishu",
    name: "飞书群机器人",
    badge: "备选 · 团队群",
    platforms: "飞书群，手机端与桌面端都能收。",
    prep: "群机器人的 Webhook 地址，形如 https://open.feishu.cn/open-apis/bot/v2/hook/...。",
    steps: [
      "在飞书群右上角「…」→ 设置 → 群机器人 → 添加机器人 → 自定义机器人。",
      "安全设置选「自定义关键词」或「IP 白名单」（本站未实现签名校验，别选签名校验）。若勾选「自定义关键词」，关键词需出现在推送内容中；后台点「测试」时会把通道配置的 keywords 一并放入测试文案以便验证。",
      "复制生成的 Webhook 地址，私下发给站长。",
      "站长在后台新增 feishu 通道并点「测试」，群里出现卡片即成功。",
    ],
    notes: [
      "推送为卡片消息：标题 + 正文 + 「查看线报」按钮。",
      "选「自定义关键词」时，关键词必须出现在推送标题或正文里，否则会被机器人拒收。",
    ],
  },
  {
    id: "wecom",
    name: "企业微信群机器人",
    badge: "备选 · 团队群",
    platforms: "企业微信群，手机端与桌面端都能收。",
    prep: "群机器人的 Webhook 地址，形如 https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=...。",
    steps: [
      "在企业微信群里点右上角「…」→ 群机器人 → 添加 → 新创建一个机器人。",
      "给机器人起个名字，创建后复制 Webhook 地址，私下发给站长。",
      "站长在后台新增 wecom 通道并点「测试」，群里出现消息即成功。",
    ],
    notes: [
      "Webhook 里的 key 就是发送凭证，泄露后任何人都能往群里发消息；重置机器人即可作废旧地址。",
      "推送为 markdown 消息，含标题、正文与「查看线报」链接。",
    ],
  },
];

export default function PushPage() {
  return (
    <>
      <h1 className="sr-only">线报推送</h1>
      <div className="section-title" style={{ marginTop: 0 }}>
        线报推送
        <span className="dim" style={{ fontSize: 12, letterSpacing: 0 }}>
          新线报秒级到达，不装 App 也能收
        </span>
      </div>

      <div className="panel" style={{ padding: "16px 18px", marginBottom: 18 }}>
        <h2 style={{ fontSize: 14, marginBottom: 8 }}>浏览器推送设置</h2>
        <p style={{ margin: "0 0 10px", color: "var(--color-text-secondary)", fontSize: 13 }}>
          开启、关闭和筛选推送都在「推送设置」页；找不到按钮时先看使用帮助。
        </p>
        <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
          <Link className="btn btn-primary" href="/settings/notify">
            去推送设置
          </Link>
          <Link className="btn" href="/help">
            使用帮助
          </Link>
        </div>
      </div>

      <div className="panel" style={{ padding: "16px 18px", marginBottom: 18 }}>
        <h2 style={{ fontSize: 14, marginBottom: 8 }}>最快的方式：订阅每日精选邮件</h2>
        <p style={{ margin: "0 0 10px", color: "var(--color-text-secondary)", fontSize: 13 }}>
          每天一封，优先发送过去 24 小时点击最多的线报，不足 8
          条用最新线报补齐，一分钟看完；不需要安装任何
          App，也不需要浏览器推送权限。邮件支持一键退订，也可通过页内退订链接确认退订。
        </p>
        <Link className="btn btn-primary" href="/subscribe">
          去订阅（填邮箱并点确认邮件）
        </Link>
      </div>

      <div className="panel" style={{ padding: "16px 18px", marginBottom: 18 }}>
        <p style={{ margin: 0, color: "var(--color-text-secondary)", fontSize: 13 }}>
          每个通道都能在后台单独配置过滤条件：频道（channelSlug）、关键词（keywords）、
          最低价（minPrice），命中才推；关键词按标题匹配、逗号/空格分隔，通道过滤对 Web Push
          还会与用户级规则叠加（两层都命中才推）。支持免打扰时段（
          <code className="mono">quietStart</code>/<code className="mono">quietEnd</code>
          ，站点时区）与同类消息合并（<code className="mono">mergeWindowSec</code>
          ，同通道窗口内相似标题只推第一条；用户可在推送设置页单独配置浏览器偏好）；多通道仍各自独立发送。
        </p>
      </div>

      <div className="panel" style={{ padding: "16px 18px", marginBottom: 18 }}>
        <h2 style={{ fontSize: 14, marginBottom: 10 }}>
          怎么选
          <span className="dim" style={{ marginLeft: 8, fontSize: 12, fontWeight: "normal" }}>
            按设备和用途挑一个就够
          </span>
        </h2>
        <ul
          style={{
            paddingLeft: 18,
            margin: 0,
            color: "var(--color-text-secondary)",
            fontSize: 13,
            lineHeight: 1.7,
          }}
        >
          <li style={{ listStyle: "disc", marginBottom: 4 }}>
            iPhone / iPad：首选 <strong>Bark</strong>；其次 Web Push（需 iOS 16.4+ 并添加到主屏幕）
            或 ntfy。
          </li>
          <li style={{ listStyle: "disc", marginBottom: 4 }}>
            安卓手机：优先 <strong>ntfy</strong> 或 Web Push，两个都不用把 KEY 交给别人。
          </li>
          <li style={{ listStyle: "disc", marginBottom: 4 }}>
            电脑浏览器：直接用 Web Push，点一下「开启浏览器推送」就行；仍需站长在后台启用 Web Push
            通道并配好 VAPID 密钥，否则收不到通知。
          </li>
          <li style={{ listStyle: "disc", marginBottom: 4 }}>
            团队/多人共享：钉钉、飞书、企业微信群机器人，一个群建一个通道。
          </li>
          <li style={{ listStyle: "disc" }}>
            只有 Web Push
            是你能自己开通的；其余五种属于站长级通道，需要联系站长配置（见下方说明）。Web Push
            仍需站长在后台启用通道并配好 VAPID 密钥，避免只点按钮却收不到通知。
          </li>
        </ul>
      </div>

      <div className="panel" style={{ padding: "16px 18px", marginBottom: 18 }}>
        <h2 style={{ fontSize: 14, marginBottom: 10 }}>
          联系我们
          <span className="dim" style={{ marginLeft: 8, fontSize: 12, fontWeight: "normal" }}>
            配置通道、反馈问题、商务合作
          </span>
        </h2>
        <ul
          style={{
            paddingLeft: 18,
            margin: 0,
            color: "var(--color-text-secondary)",
            fontSize: 13,
            lineHeight: 1.9,
          }}
        >
          <li style={{ listStyle: "disc" }}>
            QQ 群：<strong style={{ color: "var(--color-text)" }}>{SUPPORT_QQ_GROUP}</strong>
            ——加群咨询推送配置、交流线报。
          </li>
          <li style={{ listStyle: "disc" }}>
            问题反馈与商业合作：QQ{" "}
            <strong style={{ color: "var(--color-text)" }}>{CONTACT_QQ}</strong>。
          </li>
        </ul>
      </div>

      {CHANNELS.map((c) => (
        <section
          key={c.id}
          id={c.id}
          className="panel"
          style={{ padding: "16px 18px", marginBottom: 14 }}
        >
          <h2 style={{ fontSize: 14, marginBottom: 10 }}>
            {c.name}
            <span className="dim" style={{ marginLeft: 8, fontSize: 12, fontWeight: "normal" }}>
              {c.badge}
            </span>
          </h2>

          <p style={{ margin: "0 0 6px", fontSize: 13, color: "var(--color-text-secondary)" }}>
            <span className="dim" style={{ marginRight: 6 }}>
              适用平台
            </span>
            {c.platforms}
          </p>
          <p style={{ margin: "0 0 10px", fontSize: 13, color: "var(--color-text-secondary)" }}>
            <span className="dim" style={{ marginRight: 6 }}>
              需要准备
            </span>
            {c.prep}
          </p>

          <div
            style={{
              fontSize: 13,
              color: "var(--color-text-secondary)",
              marginBottom: 6,
            }}
          >
            配置步骤
          </div>
          <ol
            style={{
              paddingLeft: 18,
              margin: "0 0 10px",
              color: "var(--color-text-secondary)",
              fontSize: 13,
            }}
          >
            {c.steps.map((s) => (
              <li key={s} style={{ listStyle: "decimal", marginBottom: 4 }}>
                {s}
              </li>
            ))}
          </ol>

          <div style={{ fontSize: 13, color: "var(--color-text-secondary)" }}>
            <span className="dim" style={{ marginRight: 6 }}>
              注意
            </span>
            <ul style={{ paddingLeft: 18, margin: "4px 0 0" }}>
              {c.notes.map((n) => (
                <li key={n} style={{ listStyle: "disc", marginBottom: 2 }}>
                  {n}
                </li>
              ))}
            </ul>
          </div>
        </section>
      ))}

      <div className="notice">
        除 Web Push 外，Bark / ntfy / 钉钉 / 飞书 / 企业微信 都是「站长级通道」：KEY、topic、Webhook
        只能由站长在「后台 →
        推送」里填写，本站没有让访客自填密钥的入口。你要做的是把上面准备的凭据私下发给站长，
        由站长建通道并点「测试」确认收到。
      </div>

      <div className="notice warn">
        当前为自建后台版本：Web Push 需要服务端配好 VAPID
        密钥，若「推送设置」页提示未配置，请先联系站长；支持免打扰时段（
        <code className="mono">quietStart</code>/<code className="mono">quietEnd</code>
        ，站点时区）与同类消息合并（<code className="mono">mergeWindowSec</code>
        ，同通道窗口内相似标题只推第一条；用户可在推送设置页单独配置浏览器偏好）；多通道仍各自独立发送。
      </div>
    </>
  );
}
