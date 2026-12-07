/**
 * 淘宝物料广告位（/link）的站内点击归因。
 *
 * 只写 stat_events 的 ui_click 事件：品类通过 channel_slug + extra 落库，
 * 不碰 link_clicks / posts 的业务计数（那是正文转链专用口径）。
 * 所有维度复用现有纯函数，完整 IP / UA 不进入事件对象；本机/内网与
 * ADMIN_ALLOWED_IPS 来源按既有 PV 口径排除。
 *
 * 统计失败只 warn，绝不改变 /link 的 302 响应。本模块是纯模块：
 * 不碰 DB / Next 运行时，也不按需加载 stat.ts；写库依赖由调用方注入。
 */

import { clientIpFromHeaders } from "./client-ip.ts";
import { normalizeCategory } from "./post-categories.ts";
import { classifyDevice, classifyRegion, maskIpLabel } from "./stat-dimensions.ts";
import { isExcludedStatIp } from "./stat-collect.ts";

/** 与 StatRecord 保持结构兼容，但不 import stat.ts，避免测试直连时拖入 DB 依赖链。 */
export type MaterialClickStatEventKind =
  "pageview" | "click" | "dwell" | "login" | "ui_click" | "crawler" | "sec";
export type MaterialClickStatTargetType = "site" | "post" | "channel" | "link";
export type MaterialClickStatSourceType =
  "direct" | "search" | "external" | "utm" | "ai" | "crawler" | "security";

export type MaterialClickStatRecord = {
  kind: MaterialClickStatEventKind;
  targetType: MaterialClickStatTargetType;
  targetId: number;
  path: string;
  channelSlug: string;
  visitorKey: string;
  sourceType: MaterialClickStatSourceType;
  source: string;
  device?: string;
  region?: string;
  ipLabel?: string;
  extra?: string;
};

export type MaterialClickTraffic = {
  sourceType: MaterialClickStatSourceType;
  source: string;
};

/** 只需要请求头与 URL，避免为测试引入 next/server 运行时。 */
export type MaterialClickRequest = {
  headers: Headers;
  url: string;
};

export type MaterialClickDeps = {
  recordStat: (event: MaterialClickStatRecord, ip?: string) => Promise<void>;
  classifyTraffic: (referer: string | null, url: URL) => MaterialClickTraffic;
  makeVisitorKey: (input: { ip: string; ua: string; day: string }) => string;
  todayStamp: (d?: Date) => string;
  clientIpFromHeaders: typeof clientIpFromHeaders;
  classifyDevice: typeof classifyDevice;
  classifyRegion: typeof classifyRegion;
  maskIpLabel: typeof maskIpLabel;
  isExcludedStatIp: typeof isExcludedStatIp;
};

/** 纯依赖保持单一来源，服务端 wrapper 与单测都复用同一组实现。 */
export const materialClickPureDeps = {
  clientIpFromHeaders,
  classifyDevice,
  classifyRegion,
  maskIpLabel,
  isExcludedStatIp,
};

export type TrackMaterialClickInput = {
  /** 已由 token 校验 + normalizeCategory 白名单化；非法/空值退化为无品类。 */
  category: string | null | undefined;
  req: MaterialClickRequest;
  deps: MaterialClickDeps;
};

/** fire-and-forget 调用方无需 await：本函数内部吞掉全部异常。 */
export async function trackMaterialClick({
  category,
  req,
  deps,
}: TrackMaterialClickInput): Promise<void> {
  try {
    const channelSlug = normalizeCategory(category);
    const ip = deps.clientIpFromHeaders(req.headers);
    if (deps.isExcludedStatIp(ip, process.env.ADMIN_ALLOWED_IPS)) return;

    const ua = req.headers.get("user-agent") ?? "";
    await deps.recordStat(
      {
        kind: "ui_click",
        targetType: "link",
        targetId: 0,
        path: "/link",
        channelSlug,
        visitorKey: deps.makeVisitorKey({ ip, ua, day: deps.todayStamp().slice(0, 10) }),
        ...deps.classifyTraffic(req.headers.get("referer"), new URL(req.url)),
        device: deps.classifyDevice(ua),
        region: deps.classifyRegion(ip),
        ipLabel: deps.maskIpLabel(ip),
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
