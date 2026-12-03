import { classifyDevice, classifyRegion, maskIpLabel } from "./stat-dimensions.ts";
import { recordStat } from "./stat.ts";

/**
 * 验证码安全事件落库（U2 观测项）。
 * 只写 /24 IP 标签与粗粒度 UA 分类；邮箱/账号原文不落库，subject 摘要放 extra。
 */
export function recordCaptchaSecEvent(input: {
  ip: string;
  ua: string;
  event: "captcha_fail" | "captcha_block";
  level: number;
  reason?: string;
  subject?: string;
  local?: boolean;
}): void {
  try {
    void recordStat(
      {
        kind: "sec",
        targetType: "site",
        targetId: 0,
        path: "/captcha",
        channelSlug: "",
        visitorKey: "",
        sourceType: "security",
        source: input.event,
        device: classifyDevice(input.ua),
        region: input.local ? "" : classifyRegion(input.ip),
        ipLabel: input.local ? "local" : maskIpLabel(input.ip),
        extra: JSON.stringify({
          level: input.level,
          reason: input.reason ?? "",
          subject: input.subject ?? "",
        }).slice(0, 120),
      },
      input.ip
    ).catch(() => {});
  } catch {
    /* 安全埋点失败不影响验证流程 */
  }
}
