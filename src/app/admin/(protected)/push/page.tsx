import { getPushChannels, getPushLogs } from "@/lib/queries";
import { shortStamp } from "@/lib/format";
import {
  addPushChannelAction,
  deletePushAction,
  testPushAction,
  togglePushAction,
} from "../../actions";

export const dynamic = "force-dynamic";

const TYPE_LABEL: Record<string, string> = {
  bark: "Bark",
  ntfy: "ntfy",
  dingtalk: "钉钉",
  feishu: "飞书",
  wecom: "企业微信",
  webpush: "Web Push",
};

const PLACEHOLDER: Record<string, string> = {
  bark: '{"key":"你的KEY","server":"https://api.day.app","keywords":"纸巾,抽纸","minPrice":10}',
  ntfy: '{"topic":"zhxb_你的昵称","server":"https://ntfy.sh","keywords":"纸巾,抽纸"}',
  dingtalk:
    '{"webhook":"https://oapi.dingtalk.com/robot/send?access_token=...","secret":"SEC...","atAll":true,"keywords":"线报"}',
  feishu:
    '{"webhook":"https://open.feishu.cn/open-apis/bot/v2/hook/...","secret":"...","atAll":true,"keywords":"线报"}',
  wecom: '{"webhook":"https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=..."}',
  webpush: '{"quietStart":"23:00","quietEnd":"07:00","mergeWindowSec":600}',
};

/** 按通道类型取 JSON 示例占位；未知类型回落 bark（自有键判断，避免原型链键） */
function placeholderFor(type: string): string {
  return Object.hasOwn(PLACEHOLDER, type) ? PLACEHOLDER[type] : PLACEHOLDER.bark;
}

export default async function AdminPush({
  searchParams,
}: {
  searchParams: Promise<{ msg?: string; ok?: string; type?: string }>;
}) {
  const [channels, logs, sp] = await Promise.all([
    getPushChannels(),
    getPushLogs(20),
    searchParams,
  ]);
  const selectedType = sp.type && Object.hasOwn(PLACEHOLDER, sp.type) ? sp.type : "bark";
  const vapidReady = Boolean(
    process.env.VAPID_PRIVATE_KEY &&
    (process.env.VAPID_PUBLIC_KEY || process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY)
  );

  return (
    <>
      <div className="section-title" style={{ marginTop: 0 }}>
        推送通道
        <span className="dim" style={{ fontSize: 12, letterSpacing: 0 }}>
          {channels.length} 个通道 · 支持按频道、关键词、最低价格过滤
        </span>
      </div>

      {sp.msg && <div className={`notice${sp.ok === "1" ? "" : " warn"}`}>测试结果：{sp.msg}</div>}

      <div className="notice">
        过滤规则写在 config 里：<code className="mono">channelSlug</code>（字符串）、
        <code className="mono">keywords</code>（字符串，逗号分隔）、
        <code className="mono">minPrice</code>
        （非负数字）；免打扰与合并：<code className="mono">quietStart</code> /{" "}
        <code className="mono">quietEnd</code>（必须成对填写 &quot;HH:MM&quot;，如{" "}
        <code className="mono">{"23:00"}</code> / <code className="mono">{"07:00"}</code>
        ，按站点时区，跨零点可用）、
        <code className="mono">mergeWindowSec</code>（0–3600 的整数秒，如{" "}
        <code className="mono">600</code>，窗口内同通道相似标题只推第一条）。 钉钉/飞书可选{" "}
        <code className="mono">secret</code>（字符串，加签密钥，请勿带首尾空格；空白值经 trim
        判空后不启用加签）与 <code className="mono">atAll</code>（布尔，true 时
        @所有人）；企业微信仅支持 webhook key，不支持加签与 @所有人。 自建地址仅 Bark / ntfy
        支持（server 字段，需公网可访问，内网/回环地址会被拒绝）。 例如{" "}
        <code className="mono">
          {
            '{"channelSlug":"yaya","keywords":"纸巾,抽纸","minPrice":10,"quietStart":"23:00","quietEnd":"07:00","mergeWindowSec":600}'
          }
        </code>
        ；钉钉加签 + @所有人：{" "}
        <code className="mono">
          {
            '{"webhook":"https://oapi.dingtalk.com/robot/send?access_token=...","secret":"SEC...","atAll":true}'
          }
        </code>
        。
      </div>

      {!vapidReady && (
        <div className="notice warn">
          Web Push 未就绪：执行 <code className="mono">npx web-push generate-vapid-keys</code>，
          配置 <code className="mono">VAPID_PRIVATE_KEY</code> 以及{" "}
          <code className="mono">VAPID_PUBLIC_KEY</code> 或{" "}
          <code className="mono">NEXT_PUBLIC_VAPID_PUBLIC_KEY</code>（两个公钥变量名任一即可）。
        </div>
      )}

      <table className="table" style={{ marginBottom: 24 }}>
        <thead>
          <tr>
            <th style={{ width: 50 }}>ID</th>
            <th style={{ width: 150 }}>名称</th>
            <th style={{ width: 100 }}>类型</th>
            <th>配置</th>
            <th style={{ width: 70 }}>失败</th>
            <th style={{ width: 190 }}>操作</th>
          </tr>
        </thead>
        <tbody>
          {channels.map((c) => (
            <tr key={c.id}>
              <td className="mono">{c.id}</td>
              <td>
                {c.name}
                {!c.enabled && (
                  <span className="tag" style={{ marginLeft: 6 }}>
                    已停用
                  </span>
                )}
              </td>
              <td>{Object.hasOwn(TYPE_LABEL, c.type) ? TYPE_LABEL[c.type] : c.type}</td>
              <td
                className="mono dim"
                style={{ maxWidth: 320, overflow: "hidden", textOverflow: "ellipsis" }}
              >
                {c.config}
              </td>
              <td className="mono">{c.fail_count}</td>
              <td className="actions">
                <form action={testPushAction.bind(null, c.id)}>
                  <button className="mini-btn" type="submit">
                    测试
                  </button>
                </form>{" "}
                <form action={togglePushAction.bind(null, c.id, !c.enabled)}>
                  <button className="mini-btn" type="submit">
                    {c.enabled ? "停用" : "启用"}
                  </button>
                </form>{" "}
                <form action={deletePushAction.bind(null, c.id)}>
                  <button className="mini-btn danger" type="submit">
                    删除
                  </button>
                </form>
              </td>
            </tr>
          ))}
          {channels.length === 0 && (
            <tr>
              <td colSpan={6} className="dim">
                还没有通道，先在下面添加一个 Bark 试试。
              </td>
            </tr>
          )}
        </tbody>
      </table>

      <div className="section-title">新增通道</div>
      <form
        className="panel"
        action={addPushChannelAction}
        style={{ padding: 16, marginBottom: 24 }}
      >
        <div className="form-row">
          <div className="field">
            <label htmlFor="name">名称</label>
            <input id="name" name="name" required placeholder="我的 iPhone" />
          </div>
          <div className="field">
            <label htmlFor="type">类型</label>
            <select id="type" name="type" defaultValue={selectedType}>
              {Object.entries(TYPE_LABEL).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </div>
          <div className="field" style={{ display: "flex", alignItems: "flex-end" }}>
            <button className="btn btn-primary" type="submit" style={{ width: "100%" }}>
              添加
            </button>
          </div>
        </div>
        <div className="field">
          <label htmlFor="config">config（JSON）</label>
          <textarea
            id="config"
            name="config"
            placeholder={placeholderFor(selectedType)}
            style={{ minHeight: 90 }}
          />
        </div>
      </form>

      <div className="section-title">推送日志</div>
      <table className="table">
        <thead>
          <tr>
            <th style={{ width: 140 }}>通道</th>
            <th style={{ width: 100 }}>类型</th>
            <th style={{ width: 80 }}>结果</th>
            <th style={{ width: 150 }}>时间</th>
            <th>详情</th>
          </tr>
        </thead>
        <tbody>
          {logs.map((l) => (
            <tr key={l.id}>
              <td>{l.name ?? "—"}</td>
              <td>{Object.hasOwn(TYPE_LABEL, l.type) ? TYPE_LABEL[l.type] : l.type}</td>
              <td>
                <span className={`tag ${l.status === "ok" ? "tag-green" : "tag-red"}`}>
                  {l.status === "ok" ? "成功" : "失败"}
                </span>
              </td>
              <td className="dim">{shortStamp(l.created_at)}</td>
              <td
                className="dim"
                style={{ maxWidth: 420, overflow: "hidden", textOverflow: "ellipsis" }}
              >
                {l.detail}
              </td>
            </tr>
          ))}
          {logs.length === 0 && (
            <tr>
              <td colSpan={5} className="dim">
                还没有推送记录。
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </>
  );
}
