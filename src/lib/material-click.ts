/**
 * 淘宝物料广告位（/link）的站内点击归因。
 *
 * 只写 stat_events 的 ui_click 事件：品类通过 channel_slug + extra 落库，
 * 不碰 link_clicks / posts 的业务计数（那是正文转链专用口径）。
 * 所有维度复用现有统计工具，完整 IP / UA 不进入事件对象；本机/内网与
 * ADMIN_ALLOWED_IPS 来源按既有 PV 口径排除。
 *
 * 统计失败只 warn，绝不改变 /link 的 302 响应；依赖可注入以便单测，
 * 本模块不直接 import DB，也不改 schema。stat.ts 只在未注入依赖时按需加载，
 * 使 node:test 在没有 DB 解析器的前提下也能直接跑本模块。
 */

import { clientIpFromHeaders } from "./client-ip.ts";
import { normalizeCategory } from "./post-categories.ts";
import { classifyDevice, classifyRegion, maskIpLabel } from "./stat-dimensions.ts";
import { isExcludedStatIp } from "./stat-collect.ts";
import type { StatRecord, StatSourceType } from "./stat.ts";

/** 只需要请求头与 URL，避免为测试引入 next/server 运行时。 */
export type MaterialClickRequest = {
  headers: Headers;
  url: string;
};

export type MaterialClickDeps = {
  recordStat: (event: StatRecord, ip?: string) => Promise<void>;
  clientIpFromHeaders: typeof clientIpFromHeaders;
  classifyTraffic: (
    referer: string | null,
    url: URL
  ) => { sourceType: StatSourceType; source: string };
  classifyDevice: typeof classifyDevice;
  classifyRegion: typeof classifyRegion;
  makeVisitorKey: (input: { ip: string; ua: string; day: string }) => string;
  maskIpLabel: typeof maskIpLabel;
  todayStamp: (d?: Date) => string;
  isExcludedStatIp: typeof isExcludedStatIp;
};

/** 纯函数依赖可以静态引入：它们不碰 DB，也不依赖 Next 运行时。 */
const PURE_DEPS = {
  clientIpFromHeaders,
  classifyDevice,
  classifyRegion,
  maskIpLabel,
  isExcludedStatIp,
};

type StatDeps = Pick<
  MaterialClickDeps,
  "recordStat" | "classifyTraffic" | "makeVisitorKey" | "todayStamp"
>;

async function loadStatDeps(): Promise<StatDeps> {
  const stat = await import("./stat.ts");
  return {
    recordStat: stat.recordStat,
    classifyTraffic: stat.classifyTraffic,
    makeVisitorKey: stat.makeVisitorKey,
    todayStamp: stat.todayStamp,
  };
}

/** Explicit resolution keeps `Partial<...>` from injecting undefined into required slots. */
function resolveStatDeps(
  deps: Partial<MaterialClickDeps> | undefined,
  loaded: StatDeps | null
): StatDeps {
  const recordStat = deps?.recordStat ?? loaded?.recordStat;
  const classifyTraffic = deps?.classifyTraffic ?? loaded?.classifyTraffic;
  const makeVisitorKey = deps?.makeVisitorKey ?? loaded?.makeVisitorKey;
  const todayStamp = deps?.todayStamp ?? loaded?.todayStamp;
  if (!recordStat || !classifyTraffic || !makeVisitorKey || !todayStamp) {
    throw new TypeError("material-click: stat dependencies are unavailable");
  }
  return { recordStat, classifyTraffic, makeVisitorKey, todayStamp };
}

export type TrackMaterialClickInput = {
  /** 已由 token 校验 + normalizeCategory 白名单化；非法/空值退化为无品类。 */
  category: string | null | undefined;
  req: MaterialClickRequest;
  /** 仅供单测注入；生产调用不要传。 */
  deps?: Partial<MaterialClickDeps>;
};

/** fire-and-forget 调用方无需 await：本函数内部吞掉全部异常。 */
export async function trackMaterialClick({
  category,
  req,
  deps,
}: TrackMaterialClickInput): Promise<void> {
  try {
    const needsStatDeps =
      !deps ||
      !deps.recordStat ||
      !deps.classifyTraffic ||
      !deps.makeVisitorKey ||
      !deps.todayStamp;
    const loaded = needsStatDeps ? await loadStatDeps() : null;
    const statDeps = resolveStatDeps(deps, loaded);
    const d: MaterialClickDeps = {
      ...PURE_DEPS,
      ...statDeps,
      clientIpFromHeaders: deps?.clientIpFromHeaders ?? PURE_DEPS.clientIpFromHeaders,
      classifyDevice: deps?.classifyDevice ?? PURE_DEPS.classifyDevice,
      classifyRegion: deps?.classifyRegion ?? PURE_DEPS.classifyRegion,
      maskIpLabel: deps?.maskIpLabel ?? PURE_DEPS.maskIpLabel,
      isExcludedStatIp: deps?.isExcludedStatIp ?? PURE_DEPS.isExcludedStatIp,
    };

    const channelSlug = normalizeCategory(category);
    const ip = d.clientIpFromHeaders(req.headers);
    if (d.isExcludedStatIp(ip, process.env.ADMIN_ALLOWED_IPS)) return;

    const ua = req.headers.get("user-agent") ?? "";
    await d.recordStat(
      {
        kind: "ui_click",
        targetType: "link",
        targetId: 0,
        path: "/link",
        channelSlug,
        visitorKey: d.makeVisitorKey({ ip, ua, day: d.todayStamp().slice(0, 10) }),
        ...d.classifyTraffic(req.headers.get("referer"), new URL(req.url)),
        device: d.classifyDevice(ua),
        region: d.classifyRegion(ip),
        ipLabel: d.maskIpLabel(ip),
        extra: JSON.stringify({ feature: "tb-material", category: channelSlug }),
      },
      ip
    );
  } catch (err) {
    console.warn(
      "[material-click] 统计失败，不影响跳转",
      err instanceof Error ? err.message : String(err)
    );
  }
}
