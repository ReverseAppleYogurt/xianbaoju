import type { Metadata } from "next";
import Link from "next/link";
import PushOptIn from "@/components/push-opt-in";
import PushPreferences from "@/components/push-preferences";
import { getChannels, getPushRules } from "@/lib/queries";
import type { PushRule } from "@/lib/push-rules";
import { currentUser } from "@/lib/user-auth";
import { addPushRuleAction, deletePushRuleAction, togglePushRuleAction } from "./actions";

export const metadata: Metadata = { title: "推送设置", robots: { index: false } };
export const dynamic = "force-dynamic";

const ERRORS: Record<string, string> = {
  kind: "规则类型不正确",
  channel: "频道不存在",
  keyword: "关键词不能为空",
  content: "内容包含违法违规或不符合社区规范的信息，请修改后提交",
  limit: "最多 20 条规则，请先删除不用的",
  rate: "操作太频繁，请稍后再试",
  id: "参数错误，请刷新页面后重试",
  pref: "免打扰时段或合并窗口不合法（开始与结束需同时填写且不能相同，合并窗口 0–3600 秒）",
  "pref-missing": "当前浏览器订阅未登记或已失效，请先重新开启浏览器推送后再设置",
  "pref-owner": "该订阅已绑定其他账号，请用原账号登录后再修改",
};

function ruleLabel(rule: PushRule, channelNames: Map<string, string>): string {
  if (rule.kind === "all") return "全部线报";
  if (rule.kind === "channel") return `频道 · ${channelNames.get(rule.value) ?? rule.value}`;
  return `关键词 · ${rule.value}`;
}

export default async function NotifySettings({
  searchParams,
}: {
  searchParams: Promise<{ ok?: string; error?: string }>;
}) {
  const sp = await searchParams;
  const user = await currentUser();
  // 兼容两套 env 口径：老部署常只配 VAPID_PUBLIC_KEY（服务端），前端也要能读到
  const publicKey = process.env.VAPID_PUBLIC_KEY || process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY || "";
  const [rules, channels] = await Promise.all([
    user ? getPushRules(user.id) : Promise.resolve([] as PushRule[]),
    getChannels(),
  ]);
  const channelNames = new Map(channels.map((channel) => [channel.slug, channel.name]));
  const error = sp.error ? (ERRORS[sp.error] ?? "操作失败，请重试") : "";

  return (
    <>
      <h1 className="sr-only">推送设置</h1>
      <div className="section-title" style={{ marginTop: 0 }}>
        推送设置
        <span className="dim" style={{ fontSize: 12, letterSpacing: 0 }}>
          站内 SSE 即时刷新 + 浏览器推送到设备
        </span>
      </div>

      {error && (
        <div className="notice warn" style={{ marginBottom: 12 }}>
          {error}
        </div>
      )}
      {sp.ok === "pref" && !error && (
        <div className="notice" style={{ marginBottom: 12 }}>
          推送偏好已保存
        </div>
      )}

      <div className="panel" style={{ padding: 18, marginBottom: 16 }}>
        <h2 style={{ fontSize: 14, marginBottom: 8 }}>浏览器推送（Web Push）</h2>
        <p style={{ margin: "0 0 12px", fontSize: 13, color: "var(--color-text-secondary)" }}>
          不装 App 也能收：授权后，命中的新线报会推送到当前浏览器。iOS 需要 16.4+
          并先「添加到主屏幕」。推送还需站长在后台启用 Web Push 通道并配好 VAPID 密钥，
          否则订阅只会被保存、不会发出通知。若先匿名订阅、之后登录，本页会自动把已有订阅绑定到你的账号。
        </p>
        <PushOptIn publicKey={publicKey} />
        {!publicKey && (
          <div className="notice warn" style={{ marginTop: 12 }}>
            服务端尚未配置 VAPID：执行{" "}
            <code className="mono">npx web-push generate-vapid-keys</code>， 把公钥写入
            `VAPID_PUBLIC_KEY` 或 `NEXT_PUBLIC_VAPID_PUBLIC_KEY`（任一即可），私钥写入
            `VAPID_PRIVATE_KEY` 后重启。
          </div>
        )}
      </div>

      <div className="panel" style={{ padding: 18, marginBottom: 16 }}>
        <h2 style={{ fontSize: 14, marginBottom: 8 }}>推送规则</h2>
        <p style={{ margin: "0 0 12px", fontSize: 13, color: "var(--color-text-secondary)" }}>
          不建规则就收全站线报；建了规则只收命中的。多条规则是「或」的关系：暂停单条规则只是暂停这一条的命中；要完全静默需暂停全部规则，或点上方「关闭浏览器推送」（仅删除规则不会静默——删掉最后一条规则会恢复全量接收）。规则只作用于你自己的浏览器订阅；站长通道的过滤条件会叠加在你的规则之上（两层都命中才推送），不影响站长的外部通道。
        </p>

        {!user ? (
          <div className="notice" style={{ marginBottom: 12 }}>
            规则需要绑定账号才能跨设备保存。
            <Link
              className="btn btn-primary"
              href="/login?next=/settings/notify"
              style={{ marginLeft: 10 }}
            >
              登录后配置
            </Link>
          </div>
        ) : (
          <>
            {sp.ok && sp.ok !== "pref" && !error && (
              <div className="notice" style={{ marginBottom: 12 }}>
                已保存。
              </div>
            )}

            {rules.length ? (
              <ul style={{ listStyle: "none", padding: 0, margin: "0 0 16px" }}>
                {rules.map((rule) => (
                  <li
                    key={rule.id}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 10,
                      flexWrap: "wrap",
                      padding: "8px 0",
                      borderTop: "1px solid var(--line-soft, rgba(128,128,128,.18))",
                    }}
                  >
                    <span style={{ fontSize: 13 }}>{ruleLabel(rule, channelNames)}</span>
                    {rule.min_price ? (
                      <span className="tag tag-price">≥￥{rule.min_price}</span>
                    ) : null}
                    {rule.enabled ? null : <span className="tag">已暂停</span>}
                    <span style={{ flex: 1 }} />
                    <form action={togglePushRuleAction}>
                      <input type="hidden" name="id" value={rule.id} />
                      <input type="hidden" name="enabled" value={rule.enabled ? "0" : "1"} />
                      <button className="btn btn-ghost" type="submit">
                        {rule.enabled ? "暂停" : "启用"}
                      </button>
                    </form>
                    <form action={deletePushRuleAction}>
                      <input type="hidden" name="id" value={rule.id} />
                      <button className="btn btn-ghost" type="submit">
                        删除
                      </button>
                    </form>
                  </li>
                ))}
              </ul>
            ) : (
              <p style={{ margin: "0 0 16px", fontSize: 13, color: "var(--color-text-tertiary)" }}>
                暂无规则：当前会收到全部新线报。
              </p>
            )}

            <div className="form-row">
              <form className="field" action={addPushRuleAction}>
                <input type="hidden" name="kind" value="keyword" />
                <label htmlFor="rule-keyword">关键词</label>
                <input
                  id="rule-keyword"
                  name="value"
                  placeholder="如 显卡 / 京东"
                  maxLength={30}
                  required
                />
                <input
                  name="minPrice"
                  type="number"
                  min="0"
                  step="0.01"
                  placeholder="最低价（可选）"
                  aria-label="最低价"
                  style={{ marginTop: 8 }}
                />
                <button className="btn" type="submit" style={{ marginTop: 8 }}>
                  添加关键词
                </button>
              </form>

              <form className="field" action={addPushRuleAction}>
                <input type="hidden" name="kind" value="channel" />
                <label htmlFor="rule-channel">频道</label>
                <select id="rule-channel" name="value" defaultValue={channels[0]?.slug ?? ""}>
                  {channels.map((channel) => (
                    <option key={channel.slug} value={channel.slug}>
                      {channel.name}
                    </option>
                  ))}
                </select>
                <input
                  name="minPrice"
                  type="number"
                  min="0"
                  step="0.01"
                  placeholder="最低价（可选）"
                  aria-label="最低价"
                  style={{ marginTop: 8 }}
                />
                <button className="btn" type="submit" style={{ marginTop: 8 }}>
                  添加频道
                </button>
              </form>

              <form className="field" action={addPushRuleAction}>
                <input type="hidden" name="kind" value="all" />
                <label>全部线报</label>
                <p style={{ margin: 0, fontSize: 12, color: "var(--color-text-tertiary)" }}>
                  已有其它规则时，加这条会覆盖「只收命中项」的语义。
                </p>
                <button className="btn btn-ghost" type="submit" style={{ marginTop: 8 }}>
                  显式收全部
                </button>
              </form>
            </div>
          </>
        )}
      </div>

      <div className="panel" style={{ padding: 18, marginBottom: 16 }}>
        <h2 style={{ fontSize: 14, marginBottom: 8 }}>免打扰与同类消息合并</h2>
        <p style={{ margin: "0 0 12px", fontSize: 13, color: "var(--color-text-secondary)" }}>
          按站点时区生效；免打扰跨零点可用；合并窗口内同通道/本设备同类线报只推第一条；被免打扰或合并窗口静默跳过的线报不会产生成功推送记录；后台点「测试」不受免打扰/合并限制（测试必达）。
        </p>
        <PushPreferences />
      </div>

      <div className="panel" style={{ padding: 18 }}>
        <h2 style={{ fontSize: 14, marginBottom: 8 }}>其他通道</h2>
        <p style={{ margin: "0 0 10px", fontSize: 13, color: "var(--color-text-secondary)" }}>
          Bark / ntfy / 钉钉 / 飞书 / 企业微信
          在后台统一配置，支持按频道、关键词、最低价格过滤；钉钉/飞书支持 secret 加签与 atAll
          @所有人，企业微信仅支持 webhook key（不支持加签与 @所有人）。
        </p>
        <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
          <Link className="btn" href="/push">
            查看配置文档
          </Link>
          {user ? null : (
            <Link className="btn btn-primary" href="/login?next=/settings/notify">
              登录后绑定
            </Link>
          )}
        </div>
      </div>
    </>
  );
}
