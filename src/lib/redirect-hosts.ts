/**
 * 动态外链源白名单的统一收口：写入侧与点击侧必须走同一把闸门。
 *
 * 历史坑：`/go`、`/jump` 各自复制了一份 isSafeRedirectHost 过滤 `(await getSourceHosts())`，
 * 但 `admin/actions.ts` 与 `lib/ingest.ts` 的写入侧直接信任源 host —— 一旦 sources 表
 * 混入内网 / localhost / 本站域名，就会落「入库成功但点击必 403」的死链，甚至把用户导回本站。
 * 这里同时排除：私网 / 环回 / localhost、IP 字面量、非法 DNS 标签、站点自身 host（含子域）。
 */
import net from "node:net";
import { assertPublicUrl } from "./ssrf.ts";

const MAX_HOST_LEN = 253;
const LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
/** 本站固定域名（备案前后两个主机名都可达，见 site-origin.ts） */
const SELF_HOSTS = new Set(["xianbaoju.com", "www.xianbaoju.com"]);

function configuredSelfHost(): string | null {
  for (const raw of [process.env.SITE_URL, process.env.NEXT_PUBLIC_SITE_URL]) {
    const value = (raw ?? "").trim();
    if (!value) continue;
    try {
      const host = new URL(value).hostname.toLowerCase().replace(/\.$/, "");
      if (host && !net.isIP(host)) return host;
    } catch {
      /* 非法站点配置不参与判定，固定域名仍然生效 */
    }
  }
  return null;
}

export function isSafeRedirectHost(host: string): boolean {
  const h = String(host ?? "")
    .trim()
    .toLowerCase()
    .replace(/\.$/, "");
  if (!h || h.length > MAX_HOST_LEN) return false;
  const labels = h.split(".");
  if (labels.length < 2) return false; // 单标签（含 localhost）一律拒绝
  if (labels.some((label) => !LABEL_RE.test(label))) return false;
  // IP 字面量不能作为外链跳转目标（与 allowlist.allowedExternalUrl 同口径）
  if (net.isIP(h) !== 0 || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(h)) return false;

  const self = configuredSelfHost();
  if (SELF_HOSTS.has(h) || h.endsWith(".xianbaoju.com")) return false;
  if (self && (h === self || h.endsWith(`.${self}`))) return false;

  try {
    assertPublicUrl(`https://${h}`);
    return true;
  } catch {
    return false;
  }
}

export function safeRedirectHosts(hosts: readonly string[]): string[] {
  if (!Array.isArray(hosts)) return [];
  return [
    ...new Set(
      hosts
        .map((h) =>
          String(h ?? "")
            .trim()
            .toLowerCase()
        )
        .filter(isSafeRedirectHost)
    ),
  ];
}
