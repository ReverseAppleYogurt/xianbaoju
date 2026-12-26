export type Channel = {
  id: number;
  slug: string;
  name: string;
  prefix: string;
  color: string;
  grp: string;
  sort: number;
  is_active: number;
  description: string;
};

export type ChannelWithCount = Channel & { post_count: number };

export type FeedPost = {
  id: number;
  channel_id: number;
  title: string;
  content: string;
  image: string;
  source_name: string;
  source_url: string;
  author: string;
  platform: string;
  price: number | null;
  coupon: string;
  status: string;
  is_pinned: number;
  is_ad: number;
  hot: number;
  pv: number;
  published_at: string;
  created_at: string;
  channel_name: string;
  channel_prefix: string;
  channel_color: string;
  channel_slug: string;
  comment_count: number;
  /** 历史累计点击（含口径切换前数据，不回滚） */
  clicks: number;
  /**
   * 干净口径点击（非本地/私网且非后台白名单来源）。
   * 列表裁字段的 toFeedItems 不传该值，故这里保留可选；getPost 返回的 PostDetail 收窄为必填。
   */
  clicks_clean?: number;
  /**
   * 是否存在我方转链行（post_links.provider <> ''），0/1。
   * 列表排序用它把「能拿佣金」的内容排在不能转的内容之前；
   * SSE 事件与首屏都带该字段，保证实时插入同序。
   */
  monetizable?: number;
  /** 高置信解析出的截止时间（站点墙钟 YYYY-MM-DD HH:mm），空串 = 未识别 */
  expires_at?: string;
  /** 截止时间置信度：0 无 / 1 low / 2 high */
  expiry_confidence?: number;
  /** 自动失效评分，>=50 默认不展示 */
  invalid_score?: number;
  /** 逗号分隔的失效原因码（source_dead / expired / comment_dead / stale / no_image） */
  invalid_reason?: string;
};

export type PostImage = {
  id: number;
  url: string;
  width: number;
  height: number;
  sort: number;
  source: string;
};

/** 评论表单的 Server Action 返回状态（useActionState 用，不能放在 "use server" 文件里导出） */
export type CommentFormState = {
  error?: string;
  ok?: boolean;
  fields?: { author?: string; content?: string };
  /** 每次失败唯一，用于强制重建 CaptchaField，避免连续同类错误复用已消费的旧图 */
  captchaNonce?: string;
};

export type PostDetail = FeedPost & {
  /** 详情页始终读取干净口径计数 */
  clicks_clean: number;
  /** 仅统计跳转到我方推广链接的干净点击（provider <> '' 的 post_links 行） */
  clicks_monetized: number;
  /** 详情页图集（按 sort 升序）；无 post_images 行时回退 posts.image */
  images: PostImage[];
  links: {
    id: number;
    label: string;
    target_url: string;
    provider: string;
    clicks: number;
    clicks_clean: number;
    is_broken: number;
    checked_at: string;
  }[];
};

export type CommentLink = {
  id: number;
  comment_id: number;
  post_id: number;
  /** 评论正文中第几个 `[链接]` 占位（从 0 开始） */
  slot: number;
  raw_url: string;
  target_url: string;
  provider: string;
  label: string;
};

export type CommentRow = {
  id: number;
  post_id: number;
  author: string;
  content: string;
  status: string;
  created_at: string;
  /** 'site' = 本站用户；其它值 = 上游站点标识（如 'cjx8'） */
  source?: string;
  /** 上游评论的稳定指纹或 id，用于跨轮去重；本站为空 */
  source_id?: string;
  /** 被引用的原文，形如「冲冲冲：蹲蹲链接」 */
  quote?: string;
  /** 评论正文内链接（仅 getComments 附加；按 slot 升序），不参与 post_links / 主 CTA */
  links?: CommentLink[];
};

export type RankWindow = "1h" | "3h" | "6h";

export type Source = {
  id: number;
  name: string;
  type: "demo" | "rss" | "json" | "html" | "weibo" | "openapi";
  channel_id: number;
  url: string;
  config: string;
  platform: string;
  interval_min: number;
  is_active: number;
  last_run_at: string;
  total_runs: number;
  ok_runs: number;
  channel_name?: string;
  channel_prefix?: string;
  channel_color?: string;
  channel_slug?: string;
};

export type SourceRun = {
  id: number;
  source_id: number;
  started_at: string;
  finished_at: string;
  fetched: number;
  added: number;
  skipped: number;
  error: string;
  source_name?: string;
};

export type AdSlot = {
  id: number;
  title: string;
  description: string;
  url: string;
  position: number;
  start_at: string;
  end_at: string;
  is_active: number;
};

export type PushChannel = {
  id: number;
  user_id: number;
  name: string;
  type: string;
  config: string;
  enabled: number;
  fail_count: number;
  created_at: string;
};

export type Activity = {
  id: number;
  key: string;
  title: string;
  platform: string;
  url: string;
  color: string;
  start_at: string;
  end_at: string;
  is_active: number;
  /** 多段纯文本正文（\n\n 分段），空串表示没有正文；渲染必须走 renderContent */
  content: string;
  /** 可一键复制的口令 / 短链，空串表示没有 */
  code: string;
  /** 1 = 官方活动（活动页可按「官方」筛选），0 = 普通活动；默认 0 */
  official: number;
};
