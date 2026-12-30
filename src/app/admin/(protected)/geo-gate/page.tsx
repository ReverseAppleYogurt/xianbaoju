import { requireAdmin } from "@/lib/guard";
import { GEO_GATE_MAX_IPS, readGeoGateState } from "@/lib/geo-gate";
import { addGeoGateIpAction, removeGeoGateIpAction, setGeoGateModeAction } from "../../actions";

export const dynamic = "force-dynamic";
export const metadata = { robots: { index: false, follow: false } };

const ERROR_TEXT: Record<string, string> = {
  invalid: "闸门模式参数非法。",
  invalid_ip: "请输入合法 IPv4 或 IPv6 地址（不支持 CIDR / 主机名）。",
  limit: `手动放行名单最多 ${GEO_GATE_MAX_IPS} 个 IP。`,
  write_failed: "写入开关文件失败，请检查数据卷权限；当前仍按「国家屏蔽生效」运行。",
};

const OK_TEXT: Record<string, string> = {
  mode: "闸门模式已更新，服务器 ≤5 秒内生效。",
  added: "放行 IP 已添加，服务器 ≤5 秒内同步到 nginx 与 fail2ban。",
  removed: "放行 IP 已移除，服务器 ≤5 秒内同步。",
};

export default async function AdminGeoGatePage({
  searchParams,
}: {
  searchParams: Promise<{ ok?: string; error?: string }>;
}) {
  await requireAdmin();
  const [state, sp] = await Promise.all([readGeoGateState(), searchParams]);
  const err = sp.error ? ERROR_TEXT[sp.error] : "";
  const ok = sp.ok ? OK_TEXT[sp.ok] : "";

  return (
    <>
      <div className="section-title" style={{ marginTop: 0 }}>
        访问闸门
        <span className="dim" style={{ fontSize: 12, letterSpacing: 0 }}>
          国家维度屏蔽的手动放行开关与放行 IP 名单
        </span>
      </div>

      {err ? <div className="notice warn">{err}</div> : null}
      {ok ? <div className="notice">{ok}</div> : null}

      <div className="panel" style={{ marginBottom: 20 }}>
        <div className="section-title" style={{ marginTop: 0 }}>
          总开关
        </div>
        <p className="dim" style={{ fontSize: 13, lineHeight: 1.7 }}>
          当前状态：
          <span className={`tag ${state.mode === "enforce" ? "tag-green" : "tag-orange"}`}>
            {state.mode === "enforce" ? "国家屏蔽生效" : "已放行海外 IP"}
          </span>
          {state.updatedAt ? (
            <span className="mono" style={{ marginLeft: 10 }}>
              最后修改：{state.updatedAt}
            </span>
          ) : null}
        </p>
        <div className="actions" style={{ display: "flex", gap: 10 }}>
          <form action={setGeoGateModeAction}>
            <input type="hidden" name="mode" value="bypass" />
            <button className="mini-btn" type="submit" disabled={state.mode === "bypass"}>
              放行海外 IP（临时关闭屏蔽）
            </button>
          </form>
          <form action={setGeoGateModeAction}>
            <input type="hidden" name="mode" value="enforce" />
            <button className="mini-btn" type="submit" disabled={state.mode === "enforce"}>
              恢复国家屏蔽
            </button>
          </form>
        </div>
        <p className="dim" style={{ fontSize: 12, lineHeight: 1.7, marginTop: 12 }}>
          放行期间仅跳过国家屏蔽；既有 AI 训练爬虫 UA 拦截、漏洞路径 404、限流与 fail2ban
          行为型封禁仍生效。开关文件缺失或损坏时默认「国家屏蔽生效」，不会误放行。
        </p>
      </div>

      <div className="panel">
        <div className="section-title" style={{ marginTop: 0 }}>
          手动放行 IP
          <span className="dim" style={{ fontSize: 12, letterSpacing: 0 }}>
            精确 IPv4 / IPv6，最多 {GEO_GATE_MAX_IPS} 个
          </span>
        </div>
        <form action={addGeoGateIpAction} style={{ display: "flex", gap: 8, marginBottom: 14 }}>
          <input
            name="ip"
            placeholder="例如 3.41.210.119 或 2400:3200::1"
            maxLength={64}
            required
          />
          <button className="mini-btn" type="submit">
            添加放行
          </button>
        </form>
        <table className="table">
          <thead>
            <tr>
              <th>IP</th>
              <th style={{ width: 120 }}>操作</th>
            </tr>
          </thead>
          <tbody>
            {state.allowIps.map((ip) => (
              <tr key={ip}>
                <td className="mono">{ip}</td>
                <td className="actions">
                  <form action={removeGeoGateIpAction}>
                    <input type="hidden" name="ip" value={ip} />
                    <button className="mini-btn" type="submit">
                      移除
                    </button>
                  </form>
                </td>
              </tr>
            ))}
            {state.allowIps.length === 0 && (
              <tr>
                <td colSpan={2} className="dim">
                  暂无手动放行 IP。基线放行 CN / HK / MO / TW、私有/回环地址、12 个实测 GitHub CD
                  runner 与 ACME 挑战路径，无需在此重复添加。
                </td>
              </tr>
            )}
          </tbody>
        </table>
        <p className="dim" style={{ fontSize: 12, lineHeight: 1.7, marginTop: 12 }}>
          新增/移除后宿主机同步器在 ≤5 秒内更新 nginx geo 白名单与 fail2ban
          ignoreip（不会清空既有封禁）； 用于 GitHub runner 轮换或临时放行单个海外 IP。
        </p>
      </div>
    </>
  );
}
