export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS channels (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  prefix TEXT NOT NULL,
  color TEXT NOT NULL,
  grp TEXT NOT NULL DEFAULT '其他线报',
  sort INTEGER NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 1,
  description TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS posts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  channel_id INTEGER NOT NULL,
  title TEXT NOT NULL,
  content TEXT NOT NULL DEFAULT '',
  image TEXT NOT NULL DEFAULT '',
  source_name TEXT NOT NULL DEFAULT '',
  source_url TEXT NOT NULL DEFAULT '',
  author TEXT NOT NULL DEFAULT '',
  platform TEXT NOT NULL DEFAULT '',
  -- 同款聚合键（B2/B3 回填；空串不参与聚合，聚合只影响展示，不删行、不改 URL）
  group_key TEXT NOT NULL DEFAULT '',
  price REAL,
  -- 价格可信度：'' 正常 / 'high' >1 万（真高端商品）/ 'suspect' 疑似货号·型号误解析
  price_flag TEXT NOT NULL DEFAULT '',
  coupon TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'published',
  is_pinned INTEGER NOT NULL DEFAULT 0,
  -- 可结算转链标记（2026-12-16）：任一 post_links.provider<>'' 即 1，
  -- 由 post_links 上的触发器实时维护；列表默认排序键（见 queries.ts MONETIZABLE_ORDER）
  monetizable INTEGER NOT NULL DEFAULT 0,
  is_ad INTEGER NOT NULL DEFAULT 0,
  hot INTEGER NOT NULL DEFAULT 0,
  pv INTEGER NOT NULL DEFAULT 0,
  published_at TEXT NOT NULL,
  -- 过期时间（站点墙钟字符串，'' = 未识别/低置信不写；见 src/lib/post-expiry.ts）
  expires_at TEXT NOT NULL DEFAULT '',
  -- 过期置信度：0 无 / 1 low（只做提示）/ 2 high（可参与「已过期不展示」）
  expiry_confidence INTEGER NOT NULL DEFAULT 0,
  -- 失效评分 0–100（scripts/score-post-validity.mjs 自动计算，无需人工）：
  -- 过期 +50 / 评论失效证据 +25~50 / 帖龄>90d +20 / 无图 +5，≥阈值自动不展示
  invalid_score INTEGER NOT NULL DEFAULT 0,
  -- 打分依据（逗号分隔，便于排查误判）：expired / comment_dead:N / stale / no_image
  invalid_reason TEXT NOT NULL DEFAULT '',
  -- 最近一次自动打分的时刻（站点墙钟）；空串 = 从未打分
  invalid_checked_at TEXT NOT NULL DEFAULT '',
  fingerprint TEXT UNIQUE,
  created_at TEXT NOT NULL
);

-- 一帖多图：列表仍只用 posts.image（首图），详情页按 sort 渲染图集
CREATE TABLE IF NOT EXISTS post_images (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  post_id INTEGER NOT NULL,
  url TEXT NOT NULL,
  width INTEGER NOT NULL DEFAULT 0,
  height INTEGER NOT NULL DEFAULT 0,
  sort INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT '',
  hash TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'ok',
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_post_images_url ON post_images (post_id, url);
CREATE INDEX IF NOT EXISTS idx_post_images_post ON post_images (post_id, status, sort);

CREATE TABLE IF NOT EXISTS post_links (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  post_id INTEGER NOT NULL,
  raw_url TEXT NOT NULL,
  target_url TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT '直达链接',
  clicks INTEGER NOT NULL DEFAULT 0,
  -- 联盟转链来源（jd/pdd/tb）；空串表示「采集来的原链」。
  -- /go 用它区分「我们自己生成的推广短链」与「上游残留的推广短链」，见 src/app/go/[id]/route.ts
  provider TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS link_clicks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  post_id INTEGER NOT NULL,
  link_id INTEGER NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS comments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  post_id INTEGER NOT NULL,
  author TEXT NOT NULL,
  content TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'published',
  created_at TEXT NOT NULL
);

-- 评论正文里的链接（2026-12-23，评论也一律转链）。
-- 独立于 post_links：不进详情页主 CTA、不触发 posts.monetizable 触发器、不影响 /go 与 /jump。
-- slot = 评论正文中第几个 [链接] 占位（从 0 开始），渲染时按 slot 还原为可点击链接。
CREATE TABLE IF NOT EXISTS comment_links (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  comment_id INTEGER NOT NULL,
  post_id INTEGER NOT NULL,
  slot INTEGER NOT NULL DEFAULT 0,
  raw_url TEXT NOT NULL,
  target_url TEXT NOT NULL DEFAULT '',
  provider TEXT NOT NULL DEFAULT '',
  label TEXT NOT NULL DEFAULT ''
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_comment_links_slot ON comment_links (comment_id, slot);
CREATE INDEX IF NOT EXISTS idx_comment_links_post ON comment_links (post_id);

-- 站内留言反馈（/feedback）：只有内容、可选联系方式与来源页，不存 IP / UA
CREATE TABLE IF NOT EXISTS feedback (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  content TEXT NOT NULL,
  contact TEXT NOT NULL DEFAULT '',
  page_url TEXT NOT NULL DEFAULT '',
  -- 由详情页「举报失效」带入：运营据此一键撤下对应线报（0=通用留言）
  post_id INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'open',
  created_at TEXT NOT NULL
);

-- 同帖反馈者去重（2026-12-05）：只存 HMAC(ip|ua|固定标识)，不存原始 IP/UA/联系方式。
-- 每人每帖唯一，满 FEEDBACK_TAKE_DOWN_THRESHOLD 人后才把帖子转入人工审核。
CREATE TABLE IF NOT EXISTS feedback_reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  post_id INTEGER NOT NULL,
  reporter_key TEXT NOT NULL,
  feedback_id INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  UNIQUE (post_id, reporter_key)
);
CREATE INDEX IF NOT EXISTS idx_feedback_reports_post ON feedback_reports (post_id);

CREATE TABLE IF NOT EXISTS activities (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  key TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  platform TEXT NOT NULL DEFAULT '',
  url TEXT NOT NULL DEFAULT '',
  color TEXT NOT NULL DEFAULT '#1677ff',
  start_at TEXT NOT NULL,
  end_at TEXT NOT NULL,
  is_active INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS channels_meta (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL
);

-- 搜索建议：真实搜索词按热度排序（前台只读+累加，无用户隐私字段）
CREATE TABLE IF NOT EXISTS search_queries (
  q TEXT PRIMARY KEY,
  hits INTEGER NOT NULL DEFAULT 1,
  last_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_search_queries_hits ON search_queries (hits DESC, last_at DESC);

CREATE TABLE IF NOT EXISTS sources (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  type TEXT NOT NULL DEFAULT 'demo',
  channel_id INTEGER NOT NULL,
  url TEXT NOT NULL DEFAULT '',
  config TEXT NOT NULL DEFAULT '{}',
  platform TEXT NOT NULL DEFAULT '',
  interval_min INTEGER NOT NULL DEFAULT 30,
  is_active INTEGER NOT NULL DEFAULT 1,
  last_run_at TEXT NOT NULL DEFAULT '',
  total_runs INTEGER NOT NULL DEFAULT 0,
  ok_runs INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS source_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id INTEGER NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT NOT NULL,
  fetched INTEGER NOT NULL DEFAULT 0,
  added INTEGER NOT NULL DEFAULT 0,
  skipped INTEGER NOT NULL DEFAULT 0,
  error TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL UNIQUE,
  nickname TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL DEFAULT 'user',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS login_codes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL,
  code TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

-- 图形验证码票据：答案留在服务端（不放 cookie），cookie 只带 id，校验时一次性置 used。
-- 注意：这里不建 users.password_hash —— 老库要 ALTER TABLE 补列，见 migrations.ts v5；
-- 两处都写会让新库先建出带列的表、迁移再 ADD COLUMN 时 duplicate column 报错（同 v3 的教训）。
CREATE TABLE IF NOT EXISTS captchas (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS favorites (
  user_id INTEGER NOT NULL,
  post_id INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (user_id, post_id)
);

CREATE TABLE IF NOT EXISTS read_marks (
  user_id INTEGER NOT NULL,
  post_id INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (user_id, post_id)
);

CREATE TABLE IF NOT EXISTS push_channels (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL DEFAULT 0,
  name TEXT NOT NULL,
  type TEXT NOT NULL,
  config TEXT NOT NULL DEFAULT '{}',
  enabled INTEGER NOT NULL DEFAULT 1,
  fail_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS push_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  channel_id INTEGER NOT NULL,
  post_id INTEGER NOT NULL DEFAULT 0,
  type TEXT NOT NULL,
  status TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS push_subscriptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL DEFAULT 0,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- 用户级推送规则：没有规则的订阅者收全站（向后兼容），
-- 一旦建了规则就只收命中项（kind=all 表示显式全站）。
-- 与 push_channels 的区别：push_channels 是站长级外部通道（Bark/钉钉…），
-- 这张表只作用于该用户自己的浏览器订阅（push_subscriptions.user_id）。
CREATE TABLE IF NOT EXISTS push_rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  kind TEXT NOT NULL,
  value TEXT NOT NULL DEFAULT '',
  min_price REAL,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_push_rules ON push_rules (user_id, kind, value);
CREATE INDEX IF NOT EXISTS idx_push_rules_user ON push_rules (user_id, enabled);

-- 邮件订阅（2026-11-23）：纯 HTTP 部署下 Web Push / PWA 被浏览器要求 HTTPS，
-- 邮件是唯一可主动触达的渠道。**双 opt-in**：必须点确认信里的链接（confirmed_at 非空）
-- 才进发送列表，防止替他人订阅拖垮发信域；token 同时用于确认与退订（48 hex）。
-- 不存 IP/UA；unsubscribed_at 非空即退订（保留行用于避免再次误发与统计）。
CREATE TABLE IF NOT EXISTS email_subscribers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL UNIQUE,
  token TEXT NOT NULL,
  channel_slug TEXT NOT NULL DEFAULT '',
  -- confirmed_at 非空才进入发送列表（双 opt-in）：防止替他人订阅 + 保护发信域信誉。
  -- 该表不存 IP/UA，退订后行保留用于「防止再次误发」与统计，隐私政策已披露。
  confirmed_at TEXT,
  unsubscribed_at TEXT,
  last_sent_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_email_subscribers_token ON email_subscribers (token);

-- 每日精选发送记录：一天一行，sent/failed 便于观察投递健康度（邮件失败不重试，避免被当垃圾源）。
CREATE TABLE IF NOT EXISTS digest_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  digest_date TEXT NOT NULL UNIQUE,
  sent INTEGER NOT NULL DEFAULT 0,
  failed INTEGER NOT NULL DEFAULT 0,
  skipped INTEGER NOT NULL DEFAULT 0,
  detail TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ad_slots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  url TEXT NOT NULL DEFAULT '',
  position INTEGER NOT NULL DEFAULT 8,
  -- 展示位：默认 feed 与既有信息流插位兼容（C3 按 placement 统计曝光/CTR）
  placement TEXT NOT NULL DEFAULT 'feed',
  -- 同展示位权重，越大越靠前；默认 1 兼容旧库单序行为
  weight INTEGER NOT NULL DEFAULT 1,
  start_at TEXT NOT NULL,
  end_at TEXT NOT NULL,
  is_active INTEGER NOT NULL DEFAULT 1
);

CREATE INDEX IF NOT EXISTS idx_posts_status_time ON posts(status, published_at DESC);
CREATE INDEX IF NOT EXISTS idx_posts_channel_time ON posts(channel_id, published_at DESC);
CREATE INDEX IF NOT EXISTS idx_posts_title ON posts(title);
CREATE INDEX IF NOT EXISTS idx_comments_post ON comments(post_id, created_at);
CREATE INDEX IF NOT EXISTS idx_comments_status ON comments(post_id, status);
CREATE INDEX IF NOT EXISTS idx_links_post ON post_links(post_id);
CREATE INDEX IF NOT EXISTS idx_clicks_post_time ON link_clicks(post_id, created_at);
CREATE INDEX IF NOT EXISTS idx_runs_source_time ON source_runs(source_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_push_logs_time ON push_logs(created_at DESC);
-- 列表 SQL 是 WHERE status='published' ORDER BY is_pinned DESC, published_at DESC：
-- status 必须在最左列，否则 WHERE 用不上索引、只能回表 + TEMP B-TREE 排序。
-- 实测（21MB 库 / 9263 条 published）：offset0 9.37→0.73ms、offset5000 36.5→3.8ms、
-- offset9000 64.3→6.1ms；首页 SQL 合计 23.0→14.4ms，并根除「库越大越慢」的线性退化。
CREATE INDEX IF NOT EXISTS idx_posts_status_pin ON posts(
  status, is_pinned DESC, published_at DESC, id DESC
);
CREATE INDEX IF NOT EXISTS idx_read_marks_user_time ON read_marks(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_favorites_user_time ON favorites(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_login_codes_email ON login_codes(email);
-- 每次出图前按 (used, expires_at) 清失效票据，清理与校验都靠这张表的行数增长
CREATE INDEX IF NOT EXISTS idx_captchas_expires ON captchas(expires_at);
-- 反馈列表实为 ORDER BY created_at DESC，与索引列序一致可避免 filesort
CREATE INDEX IF NOT EXISTS idx_feedback_time ON feedback(created_at DESC);

-- 统计事件明细（保留期 180 天，口径见 src/lib/data-retention.ts；日聚合 stat_daily 才是长期数据）：
-- 完整来源 IP 自本次起仅落 ip_full 一列，用于后台安全审计与来源定位，仅后台可见，
-- 随 stat_events 保留 180 天；不进事件对象、不进日志，也不进 stat_daily 日汇总。
-- 脱敏 ip_label 仍保留（IPv4 /24 掩码如 1.2.3.* / IPv6 前两组），老数据靠它回退展示。
-- device/region 仍是粗分维度：设备大类、国内省/市或境外国家（PV）、click/sec 大区；
-- 均由 stat-dimensions.ts / geoip.ts 产出。完整 UA / referer 仍绝不落库（防 query token 泄露）；
-- 老库分别靠 migrations.ts v11（device/region/ip_label）与 v33（ip_full）补列；
-- 统计事件真人判定列与 v34/v35/v36 的干净列同属「新增列」，不写进 SCHEMA_SQL
-- （避免新库 ADD COLUMN duplicate column，见 tests/migrations-clean-clicks.test.ts），
-- 统一由 migrations.ts v46 单列单迁移 + guard 补齐：v46 前历史行无 clean 判定、默认 0。
CREATE TABLE IF NOT EXISTS stat_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id INTEGER NOT NULL DEFAULT 0,
  path TEXT NOT NULL DEFAULT '',
  channel_slug TEXT NOT NULL DEFAULT '',
  visitor_key TEXT NOT NULL DEFAULT '',
  source_type TEXT NOT NULL DEFAULT 'direct',
  source TEXT NOT NULL DEFAULT '',
  device TEXT NOT NULL DEFAULT '',
  region TEXT NOT NULL DEFAULT '',
  ip_label TEXT NOT NULL DEFAULT '',
  -- 完整来源 IP（clip 64）：仅后台安全审计/来源定位可见，随明细保留 180 天；不建索引。
  ip_full TEXT NOT NULL DEFAULT '',
  -- visitor_stable：HMAC(ip|ua|week) 7 天轮换键（仅 pageview 写入），供本周留存分析；
  -- extra：JSON 扩展（如 ui_click 的 {"g":5,"el":"a"} 九宫格桶），老库靠 migrations v12 补列。
  visitor_stable TEXT NOT NULL DEFAULT '',
  extra TEXT NOT NULL DEFAULT '',
  -- 设备明细三列（parseDeviceDetail 粗粒度文本，完整 UA 绝不落库）：型号 / 系统版本 / 浏览器主版本。
  -- 苹果 UA 不含机型（只有 iPhone/iPad）、新版 Android Chrome 型号冻结为 K、Windows 不分 10/11，
  -- 均为 UA 熵降低的天然限制；老库靠 migrations v14/v15/v16 补列。
  device_model TEXT NOT NULL DEFAULT '',
  device_os TEXT NOT NULL DEFAULT '',
  device_browser TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_stat_events_created ON stat_events (created_at);
CREATE INDEX IF NOT EXISTS idx_stat_events_target ON stat_events (kind, target_type, target_id, created_at);
-- 后台统计/日聚合普遍按 kind + created_at 窗口过滤；idx_stat_events_target 的 created_at
-- 排在第 4 列，只能按 kind 扫全部行再过滤时间。复合索引让时间范围直接进入 SEARCH 条件。
-- 新库建表即生效；老库另由 migrations.ts v44 补齐（IF NOT EXISTS 幂等）。
CREATE INDEX IF NOT EXISTS idx_stat_events_kind_time ON stat_events (kind, created_at);
CREATE INDEX IF NOT EXISTS idx_stat_events_visitor ON stat_events (visitor_key, created_at);
CREATE INDEX IF NOT EXISTS idx_stat_events_channel ON stat_events (channel_slug, created_at);
-- idx_stat_events_ip_label 依赖 v11 迁移补列，放在 POST_DEFAULTS_INDEX_SQL（db.ts 在迁移后执行），
-- 不能放在这里：老库执行 SCHEMA_SQL 时还没有 ip_label 列，会直接启动失败。

-- 统计日聚合：周/月/季/年趋势由日表 SQL 滚动求和，不建额外表
CREATE TABLE IF NOT EXISTS stat_daily (
  stat_date TEXT NOT NULL,
  scope TEXT NOT NULL,
  scope_id INTEGER NOT NULL DEFAULT 0,
  pv INTEGER NOT NULL DEFAULT 0,
  uv INTEGER NOT NULL DEFAULT 0,
  clicks INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (stat_date, scope, scope_id)
);
CREATE INDEX IF NOT EXISTS idx_stat_daily_scope ON stat_daily (scope, scope_id, stat_date);

-- 自动审核审计日志：每条自动判定都留痕，含被判帖子快照，供「人只看日志」复核与回滚。
-- 新库由此建表；老库靠 migrations.ts v8 补（两处都是 IF NOT EXISTS，幂等，与 v2/v4/v7 同款）。
-- 只建表不改任何既有列，避免 v3/v5 的 duplicate column 坑。
CREATE TABLE IF NOT EXISTS auto_review_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  post_id INTEGER NOT NULL,
  post_title TEXT NOT NULL DEFAULT '',
  post_content TEXT NOT NULL DEFAULT '',
  post_source_url TEXT NOT NULL DEFAULT '',
  action TEXT NOT NULL,
  reasons TEXT NOT NULL DEFAULT '',
  mode TEXT NOT NULL DEFAULT 'shadow',
  engine TEXT NOT NULL DEFAULT 'rule',
  signal TEXT NOT NULL DEFAULT '{}',
  applied INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_auto_review_log_time ON auto_review_log(created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_auto_review_log_action ON auto_review_log(action, created_at DESC);

-- 用户数据导出/删除审计（U3）：只留不可逆邮箱摘要与计数，不存邮箱原文/IP/UA。
CREATE TABLE IF NOT EXISTS user_ops_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  email_hmac TEXT NOT NULL DEFAULT '',
  operation TEXT NOT NULL,
  actor TEXT NOT NULL DEFAULT 'self',
  channel TEXT NOT NULL DEFAULT 'web',
  mode TEXT NOT NULL DEFAULT 'apply',
  status TEXT NOT NULL DEFAULT 'success',
  request_id TEXT NOT NULL DEFAULT '',
  detail TEXT NOT NULL DEFAULT '{}',
  export_path TEXT NOT NULL DEFAULT '',
  backup_path TEXT NOT NULL DEFAULT '',
  error TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_user_ops_log_user_time ON user_ops_log(user_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_user_ops_log_op_time ON user_ops_log(operation, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_user_ops_log_time ON user_ops_log(created_at DESC);
`;

/**
 * 依赖 ensureDefaults() 补列的索引，必须在 ensureDefaults 之后执行（见 db.ts:createStore）。
 * post_links.is_broken / checked_at 由 defaults.ts 的 ensureColumn 补；
 * 放进 SCHEMA_SQL 会让老库在建表阶段就报 "no such column"。
 * 同时补上按时间清理明细表所需的首列索引，避免 prune 全表扫描。
 */
export const POST_DEFAULTS_INDEX_SQL = `
-- 依赖 v11 迁移补列 ip_label，必须等 db.ts 跑完 runMigrations 再建（老库在 SCHEMA_SQL 阶段还没这列）
CREATE INDEX IF NOT EXISTS idx_stat_events_ip_label ON stat_events (ip_label, created_at);
CREATE INDEX IF NOT EXISTS idx_posts_channel_status ON posts(channel_id, status, is_pinned DESC, published_at DESC, id DESC);
-- 相似帖召回（getSourcePostTitles：WHERE source_name=? AND status='published' ORDER BY id DESC）
-- 与按源统计（getSourcePostUrls）的索引：旧 idx_posts_source(source_name, id DESC) 不含 status，
-- 规划器宁愿走 idx_posts_status_id 再逐行回表过滤 source_name（生产 50 万行实测 383-400ms）。
-- 重建为 (source_name, status, id DESC)：两个等值条件直接进 SEARCH，ORDER BY id DESC 与索引序一致免排序。
-- 这里用 DROP+CREATE 而非 IF NOT EXISTS：同名索引列序变了，IF NOT EXISTS 会保留旧定义永不升级；
-- DROP 幂等（不存在则 no-op），首次启动重建一次，之后每次启动 DROP+CREATE 也只是重建同一结构。
-- 本段在 runMigrations + ensureDefaults 之后执行，source_name/status/id 列必然已存在。
DROP INDEX IF EXISTS idx_posts_source;
CREATE INDEX IF NOT EXISTS idx_posts_source ON posts(source_name, status, id DESC);
CREATE INDEX IF NOT EXISTS idx_links_checked ON post_links(checked_at);
CREATE INDEX IF NOT EXISTS idx_links_broken ON post_links(is_broken, checked_at);
CREATE INDEX IF NOT EXISTS idx_clicks_time ON link_clicks(created_at);
-- rankPosts 窗口聚合（WHERE created_at >= ? GROUP BY post_id，SUM(CASE WHEN is_clean=1 ...)）
-- 的幂等覆盖索引：created_at 范围直接进入 SEARCH 条件，post_id/is_clean 留在索引内免回表。
-- 依赖 migrations v46 补的 link_clicks.is_clean，故与其余开机必执行索引同放本段。
CREATE INDEX IF NOT EXISTS idx_clicks_rank_window ON link_clicks(created_at, post_id, is_clean);
CREATE INDEX IF NOT EXISTS idx_runs_time ON source_runs(started_at);
CREATE INDEX IF NOT EXISTS idx_login_codes_created ON login_codes(created_at);
-- 登录/重置验证码按 (email, purpose) 取最新可用票据；migrations v38 的 guard 探列 purpose
-- 命中时会整段跳过 sql（含建索引），半状态老库会漏掉该索引，在此兜底补齐。
-- 与 migrations.ts v38 的索引定义逐字一致；本段在 runMigrations + ensureDefaults 之后执行，
-- 列必然已存在，老库已建过则 IF NOT EXISTS 成 no-op。
CREATE INDEX IF NOT EXISTS idx_login_codes_purpose ON login_codes (email, purpose, used, expires_at);
-- 全新库的 SCHEMA_SQL 已直接建好 expires_at/invalid_score，v21/v23 迁移 guard 返回 true
-- 会整段跳过 sql 数组（含建索引）；在此补齐，与 migrations.ts 的索引定义逐字一致。
-- 老库已建过则 IF NOT EXISTS 成 no-op，无写放大（本段在 runMigrations 之后执行，列必然已存在）。
CREATE INDEX IF NOT EXISTS idx_posts_expiry ON posts(expires_at) WHERE status = 'published' AND expires_at <> '';
CREATE INDEX IF NOT EXISTS idx_posts_invalid ON posts(invalid_score) WHERE status = 'published';
-- 列表默认排序（is_pinned DESC, monetizable DESC, published_at DESC, id DESC）必须能直接走索引，
-- 否则 20k/30k 行会全表扫 + TEMP B-TREE（2026-12-16 实测慢 50-100 倍）。
-- 新库/老库都由本段统一建：老库的 monetizable 列由 migrations v43 在 runMigrations 阶段补齐，
-- 本段在 runMigrations + ensureDefaults 之后执行，列必然已存在。
CREATE INDEX IF NOT EXISTS idx_posts_status_pin_mon ON posts(status, is_pinned DESC, monetizable DESC, published_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_posts_channel_pin_mon ON posts(channel_id, status, is_pinned DESC, monetizable DESC, published_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_posts_status_id ON posts(status, id DESC);
-- 价格排序（priceAsc/priceDesc）的 ORDER BY 是
-- is_pinned DESC, CASE WHEN price IS NULL THEN 1 ELSE 0 END, price, monetizable DESC, published_at DESC, id DESC
-- （queries.ts postOrderBy/PRICE_ORDER）。表达式索引必须与查询里的 ORDER BY 表达式逐字一致
-- （表名前缀差异不影响匹配），否则 20k+ 行列表会全表扫 + TEMP B-TREE。两条索引分别对应
-- price ASC / price DESC 的排序方向；NULL 价恒排最后的 CASE 键也一并进索引免排序。
-- 本段在 runMigrations + ensureDefaults 之后执行，price/monetizable 列必然已存在。
CREATE INDEX IF NOT EXISTS idx_posts_price_asc ON posts(status, is_pinned DESC, (CASE WHEN price IS NULL THEN 1 ELSE 0 END), price, monetizable DESC, published_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_posts_price_desc ON posts(status, is_pinned DESC, (CASE WHEN price IS NULL THEN 1 ELSE 0 END), price DESC, monetizable DESC, published_at DESC, id DESC);
-- 平台筛选（queries.ts 平台过滤口径只查已发布且 platform 非空的帖）走部分索引：
-- platform<>'' 的行才入索引，过滤条件直接进 SEARCH 免回表；platform 列 v11 已有，
-- 本段在 runMigrations + ensureDefaults 之后执行，列必然已存在，老库幂等补建。
CREATE INDEX IF NOT EXISTS idx_posts_platform ON posts(platform) WHERE status = 'published' AND platform <> '';
-- 平台下拉 DISTINCT（getPlatforms：SELECT DISTINCT platform ... WHERE status='published'
-- AND platform<>'' ORDER BY platform ASC）实测未选上面的部分索引，走了 idx_posts_status_id
-- + TEMP B-TREE FOR DISTINCT（生产 50 万行 467-472ms）。非部分索引 (status, platform)：
-- status 等值 + platform 去重/排序都能直接按索引序读，免 TEMP B-TREE；platform 一并留索引内免回表。
-- 部分索引对规划器的可用性判断更挑剔（含 WHERE 子句需与查询条件匹配），这里刻意建全量索引兜底；
-- 原部分索引保留不动（平台筛选等值路径仍受益，删掉会让筛选查询回表）。
CREATE INDEX IF NOT EXISTS idx_posts_status_platform ON posts(status, platform);
-- push_logs 按通道排查（后台推送日志按通道+状态过滤、created_at 倒序取最近）：
-- channel_id/status 等值前缀 + created_at 排序，post_id 留在索引内免回表。
CREATE INDEX IF NOT EXISTS idx_push_logs_channel_time ON push_logs(channel_id, status, created_at DESC, post_id);
-- 站内搜索扩展（queries.ts searchCommentsAndActivities）的评论查询：
-- WHERE cm.status = 'published' ... ORDER BY cm.created_at DESC, cm.id DESC LIMIT ?
-- 既有 idx_comments_post(post_id, created_at) / idx_comments_status(post_id, status) 都以 post_id 为前导列，
-- 跨帖按状态+时间取最新评论只能全表扫（生产 84,604 行实测 LIKE 查询 ~586ms）。
-- (status, created_at DESC, id DESC)：status 等值进入 SEARCH 条件，ORDER BY 与索引序一致免排序。
CREATE INDEX IF NOT EXISTS idx_comments_status_time ON comments(status, created_at DESC, id DESC);
-- deletePost 的 8 张子表删除里，push_logs / favorites / read_marks 只有 post_id 关联：
-- push_logs 没有任何以 post_id 开头的索引；favorites / read_marks 的主键是 (user_id, post_id)，
-- post_id 不是前缀，按 post_id 单条件 DELETE 只能全表扫。三张表各补单列 post_id 索引。
CREATE INDEX IF NOT EXISTS idx_push_logs_post ON push_logs(post_id);
CREATE INDEX IF NOT EXISTS idx_favorites_post ON favorites(post_id);
CREATE INDEX IF NOT EXISTS idx_read_marks_post ON read_marks(post_id);
-- 维护 posts.monetizable：读路径不再做 EXISTS 子查询，写入时按帖重算（每次只更新对应 post）。
-- provider='' 的原链不算可结算；删除最后一条转链行后必须回落 0（不能只增不减）；
-- 更新 post_id 换帖时新旧两帖都要重算；UPDATE OF provider, post_id 不覆盖高频的 clicks 更新。
CREATE TRIGGER IF NOT EXISTS post_links_mon_ai AFTER INSERT ON post_links BEGIN
  UPDATE posts SET monetizable = CASE WHEN EXISTS (SELECT 1 FROM post_links WHERE post_id = NEW.post_id AND provider <> '') THEN 1 ELSE 0 END WHERE id = NEW.post_id;
END;
CREATE TRIGGER IF NOT EXISTS post_links_mon_au AFTER UPDATE OF provider, post_id ON post_links BEGIN
  UPDATE posts SET monetizable = CASE WHEN EXISTS (SELECT 1 FROM post_links WHERE post_id = NEW.post_id AND provider <> '') THEN 1 ELSE 0 END WHERE id = NEW.post_id;
  UPDATE posts SET monetizable = CASE WHEN EXISTS (SELECT 1 FROM post_links WHERE post_id = OLD.post_id AND provider <> '') THEN 1 ELSE 0 END WHERE id = OLD.post_id AND OLD.post_id <> NEW.post_id;
END;
CREATE TRIGGER IF NOT EXISTS post_links_mon_ad AFTER DELETE ON post_links BEGIN
  UPDATE posts SET monetizable = CASE WHEN EXISTS (SELECT 1 FROM post_links WHERE post_id = OLD.post_id AND provider <> '') THEN 1 ELSE 0 END WHERE id = OLD.post_id;
END;
`;
