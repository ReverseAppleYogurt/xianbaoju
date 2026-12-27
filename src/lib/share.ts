/** 分享平台清单：顺序即分享栏按钮顺序，也是 UTM 的 utm_source 取值。 */
export type SharePlatform = "wechat" | "weibo" | "qq" | "xiaohongshu" | "douyin";

export const SHARE_PLATFORMS: readonly SharePlatform[] = [
  "wechat",
  "weibo",
  "qq",
  "xiaohongshu",
  "douyin",
];

const PLATFORM_LABELS: Record<SharePlatform, string> = {
  wechat: "微信",
  weibo: "微博",
  qq: "QQ",
  xiaohongshu: "小红书",
  douyin: "抖音",
};

const COPY_HINTS: Record<"wechat" | "xiaohongshu" | "douyin", string> = {
  wechat: "已复制，去微信粘贴分享",
  xiaohongshu: "已复制，去小红书粘贴分享",
  douyin: "已复制，去抖音粘贴分享",
};

/** 只接受 http/https URL，补齐 UTM 并保留原有查询参数；非法输入返回空串。 */
export function withShareUtm(url: string, source: string, medium: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
    parsed.searchParams.set("utm_source", source);
    parsed.searchParams.set("utm_medium", medium);
    parsed.searchParams.set("utm_campaign", "share");
    return parsed.toString();
  } catch {
    return "";
  }
}

/**
 * 非五平台分享入口（系统分享 / 帖子二维码等）的 UTM 归因：
 * 复用 withShareUtm 的 http/https 协议白名单、查询参数保留与编码检查，
 * 默认 utm_campaign=share；非法 URL 返回空串。
 */
export function withEntryUtm(url: string, source: string, medium: string): string {
  return withShareUtm(url, source, medium);
}

export type ShareAction = {
  platform: SharePlatform;
  label: string;
  mode: "open" | "copy";
  href?: string;
  copyText?: string;
  hint: string;
};

/** 纯函数：按 SHARE_PLATFORMS 顺序产出 5 个分享动作，不触碰 DOM / 网络。 */
export function buildShareActions(input: {
  title: string;
  url: string;
  description?: string;
  utmMedium?: string;
}): ShareAction[] {
  const { title, url, description = "", utmMedium = "social" } = input;
  return SHARE_PLATFORMS.map((platform): ShareAction => {
    const label = PLATFORM_LABELS[platform];
    const shareUrl = withShareUtm(url, platform, utmMedium);
    if (platform === "weibo") {
      return {
        platform,
        label,
        mode: "open",
        href: shareUrl
          ? `https://service.weibo.com/share/share.php?url=${encodeURIComponent(shareUrl)}&title=${encodeURIComponent(title)}`
          : "",
        hint: "打开微博分享",
      };
    }
    if (platform === "qq") {
      return {
        platform,
        label,
        mode: "open",
        href: shareUrl
          ? `https://connect.qq.com/widget/shareqq/index.html?url=${encodeURIComponent(shareUrl)}&title=${encodeURIComponent(title)}&desc=${encodeURIComponent(description)}`
          : "",
        hint: "打开 QQ 分享",
      };
    }
    return {
      platform,
      label,
      mode: "copy",
      copyText: shareUrl ? `${title} ${shareUrl}` : "",
      hint: COPY_HINTS[platform],
    };
  });
}
