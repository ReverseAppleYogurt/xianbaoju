import { getLinksToCheck, markLinkChecked } from "./queries";
import { assertPublicUrlDeep } from "./ssrf";
import { shouldProbe } from "./jd-union-pure.ts";

const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

const BROKEN_STATUS = new Set([404, 410, 451]);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_HOPS = 5;

/**
 * 失效链接检测会对外发请求，目标 URL 来自采集/导入（可被写成任意地址），
 * 所以必须按采集器同一标准防 SSRF：入口 DNS 复查 + 逐跳 manual 校验。
 * 不能再用 `redirect: "follow"`——302 到 169.254.169.254 会直接绕过入口校验。
 */
async function fetchWithGuard(
  url: string,
  method: "HEAD" | "GET",
  deadline: number
): Promise<Response> {
  await assertPublicUrlDeep(url);
  let current = url;

  for (let hop = 0; hop <= MAX_HOPS; hop++) {
    // 整条重定向链共享一个 8s 预算：每跳各起一个 8s timeout 时，
    // 25 条链接 × HEAD/GET × 6 跳会远超接口 maxDuration=300s，最后一条都写不回去。
    const remaining = Math.max(500, deadline - Date.now());
    const res = await fetch(current, {
      method,
      redirect: "manual",
      headers: { "User-Agent": UA, Accept: "*/*" },
      signal: AbortSignal.timeout(remaining),
    });
    if (!REDIRECT_STATUSES.has(res.status)) return res;

    const location = res.headers.get("location") ?? "";
    if (!location) return res;
    await res.body?.cancel();

    let next: string;
    try {
      next = new URL(location, current).toString();
    } catch {
      return res;
    }
    if (hop === MAX_HOPS) throw new Error(`重定向超过 ${MAX_HOPS} 跳，已中止`);
    await assertPublicUrlDeep(next, undefined, { rejectNonDefaultPort: true });
    current = next;
  }

  throw new Error(`重定向超过 ${MAX_HOPS} 跳，已中止`);
}

async function probe(url: string): Promise<{ broken: boolean; status: number; unknown: boolean }> {
  const deadline = Date.now() + 8000;
  try {
    let res = await fetchWithGuard(url, "HEAD", deadline);
    // 不少站点不支持 HEAD 或直接挡 UA，用 GET 再确认一次
    if (res.status === 405 || res.status === 501 || res.status === 403) {
      res = await fetchWithGuard(url, "GET", deadline);
      await res.body?.cancel();
    }
    const broken = BROKEN_STATUS.has(res.status) || res.status >= 500;
    return { broken, status: res.status, unknown: false };
  } catch {
    // 超时 / DNS / TLS 失败：可能是瞬时问题，先不判死
    return { broken: false, status: 0, unknown: true };
  }
}

/** 抽样检测失效链接，返回统计 */
export async function checkLinks(limit = 25) {
  const links = await getLinksToCheck(limit);
  let checked = 0;
  let broken = 0;
  let unknown = 0;

  // 接口 maxDuration=300s：留 60s 余量给写库与响应，避免整轮白跑
  const deadline = Date.now() + 240_000;
  for (const link of links) {
    if (Date.now() > deadline) break;
    if (!shouldProbe(link.target_url)) {
      // 跳过也必须落 checked_at，否则 checked_at='' 的短链会永远占满抽样池
      await markLinkChecked(link.id, false);
      continue;
    }
    const result = await probe(link.target_url);
    await markLinkChecked(link.id, result.broken);
    checked++;
    if (result.broken) broken++;
    if (result.unknown) unknown++;
  }

  return { checked, broken, unknown, total: links.length };
}
