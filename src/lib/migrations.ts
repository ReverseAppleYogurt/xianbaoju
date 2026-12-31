import type { Database } from "sql.js";

/**
 * 最小版本化迁移。
 *
 * 背景：建表语句集中在 `schema.ts`（只有 `CREATE TABLE IF NOT EXISTS`），加列靠 `defaults.ts` 的
 * `ensureColumn`。这两招能兜住「新增一列」，但改列类型、改名、拆表、回滚都没有位置安放，
 * 也没有「这个库已经升到第几版」的记录。这里补上版本表 + 顺序执行的迁移清单。
 *
 * 约束：
 * - 迁移在 `createStore()` 里、`SCHEMA_SQL` 之后、`ensureDefaults()`/种子数据之前执行，
 *   保证后续代码看到的一定是最终结构；
 * - 每条迁移单独一个事务，失败整体回滚并抛错（启动即失败，不静默跳过）；
 * - 一条迁移只写「上一版 → 这一版」的增量，不重复建表。
 */

export type Migration = {
  version: number;
  name: string;
  sql: string[];
  /**
   * 可选前置守卫：返回 true 才执行 sql。用于 ADD COLUMN 这类无法 IF NOT EXISTS 的语句——
   * 若库已被手工/并发加过同名列，guard 探测到就直接记录版本、跳过 SQL，避免 duplicate column 让启动失败。
   */
  guard?: (db: Database) => boolean;
  /**
   * 逐句守卫（下标与 sql 对齐）：返回 true 表示仅跳过这一句，其余语句照常执行。
   * 用于一条迁移包含多列 ALTER 时按单列独立探测，避免单列 guard 命中跳过整段 sql
   * （半列库里其余列缺失会让后续 POST_DEFAULTS_INDEX_SQL 抛 no such column）。
   * 元素为 undefined 表示该句无条件执行。
   */
  sqlGuards?: Array<((db: Database) => boolean) | undefined>;
  /**
   * 不受 guard 影响的幂等语句（如存量 UPDATE 回填），在同一事务内始终执行。
   * 用于把「补列」与「存量回填」拆开：列已存在使 guard 命中时，回填仍照常执行。
   */
  unguardedSql?: string[];
};

/**
 * 迁移清单，按 `version` 升序执行，已应用过的（记录在 `schema_migrations`）自动跳过。
 *
 * 加一条迁移的做法：
 * 1. 追加 `{ version: 上一条 + 1, name: "简短的英文说明", sql: ["...", "..."] }`；
 * 2. `sql` 里按执行顺序写增量语句，**已经发布过的迁移不要改**（数据库里已记了该 version，
 *    改了也不会重跑），要修正就再加一条新的；
 * 3. sql.js 里没有跨语句的 DDL 事务限制，但「改列/改名」要按
 *    「建新表 → INSERT INTO ... SELECT → DROP 旧表 → ALTER TABLE ... RENAME TO」四步写。
 *
 * 示例（示范写法，当前没有启用）：
 *
 * ```ts
 * MIGRATIONS.push({
 *   version: 1,
 *   name: "add_posts_source_author",
 *   sql: [
 *     "ALTER TABLE posts ADD COLUMN source_author TEXT NOT NULL DEFAULT ''",
 *     "UPDATE posts SET source_author = '' WHERE source_author IS NULL",
 *   ],
 * });
 * ```
 *
 */
export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: "idx_posts_status_pin",
    // 旧索引 (is_pinned, published_at) 缺 status 前缀，WHERE status='published' 用不上，
    // 只能回表 + TEMP B-TREE 排序，且随 OFFSET 线性变慢（offset 9000 时 64ms）。
    // schema.ts 里的 CREATE INDEX IF NOT EXISTS 对已有索引不生效，老库必须靠这条迁移重建。
    sql: [
      "DROP INDEX IF EXISTS idx_posts_pin_time",
      `CREATE INDEX IF NOT EXISTS idx_posts_status_pin ON posts(status, is_pinned DESC, published_at DESC, id DESC)`,
    ],
  },
  {
    version: 2,
    name: "post_images",
    // 老库也要有图集；并把 posts.image 回填成 sort=0，保证升级后详情页不突然丢图。
    // 唯一键是 (post_id, url)，INSERT OR IGNORE 可重复执行，迁移天然幂等。
    sql: [
      `CREATE TABLE IF NOT EXISTS post_images (
         id INTEGER PRIMARY KEY AUTOINCREMENT,
         post_id INTEGER NOT NULL,
         url TEXT NOT NULL,
         width INTEGER NOT NULL DEFAULT 0,
         height INTEGER NOT NULL DEFAULT 0,
         sort INTEGER NOT NULL DEFAULT 0,
         source TEXT NOT NULL DEFAULT '',
         hash TEXT NOT NULL DEFAULT '',
         status TEXT NOT NULL DEFAULT 'ok',
         created_at TEXT NOT NULL)`,
      `CREATE UNIQUE INDEX IF NOT EXISTS uq_post_images_url ON post_images (post_id, url)`,
      `CREATE INDEX IF NOT EXISTS idx_post_images_post ON post_images (post_id, status, sort)`,
      `INSERT OR IGNORE INTO post_images (post_id, url, sort, source, status, created_at)
       SELECT id, image, 0, 'legacy', 'ok', created_at FROM posts
        WHERE image <> '' AND image LIKE 'http%'`,
    ],
  },
  {
    version: 3,
    name: "comments_upstream_source",
    // 上游评论混入现有 comments 表：source='site' 是本站（默认值，顺带回填老行）。
    // 去重靠部分唯一索引 (post_id, source, source_id)：本站行 source_id 为空，不参与唯一约束，
    // 否则所有本站评论都会因 ('site','') 相同而互相冲突。
    // 注意：不要再把这 3 列写进 schema.ts —— 新库会先建旧表，再由本迁移 ADD COLUMN，
    // 两处都写会导致 duplicate column name，启动直接失败。
    sql: [
      `ALTER TABLE comments ADD COLUMN source TEXT NOT NULL DEFAULT 'site'`,
      `ALTER TABLE comments ADD COLUMN source_id TEXT NOT NULL DEFAULT ''`,
      `ALTER TABLE comments ADD COLUMN quote TEXT NOT NULL DEFAULT ''`,
      `CREATE UNIQUE INDEX IF NOT EXISTS uq_comments_source
         ON comments(post_id, source, source_id) WHERE source_id <> ''`,
      `CREATE INDEX IF NOT EXISTS idx_comments_source ON comments(source, id DESC)`,
    ],
  },
  {
    version: 4,
    name: "push_rules",
    // 用户级推送规则。新库由 schema.ts 直接建，老库靠这条补齐；
    // 表用 IF NOT EXISTS + 唯一索引，重复执行幂等，不会和 schema.ts 冲突。
    sql: [
      `CREATE TABLE IF NOT EXISTS push_rules (
         id INTEGER PRIMARY KEY AUTOINCREMENT,
         user_id INTEGER NOT NULL,
         kind TEXT NOT NULL,
         value TEXT NOT NULL DEFAULT '',
         min_price REAL,
         enabled INTEGER NOT NULL DEFAULT 1,
         created_at TEXT NOT NULL)`,
      `CREATE UNIQUE INDEX IF NOT EXISTS uq_push_rules ON push_rules (user_id, kind, value)`,
      `CREATE INDEX IF NOT EXISTS idx_push_rules_user ON push_rules (user_id, enabled)`,
    ],
  },
  {
    version: 5,
    name: "users_password_hash",
    // 邮箱+密码登录。空串代表「这个账号没设过密码」——老账号（仅验证码登录创建）
    // 和升级前的所有用户都落在这个状态，密码登录必须显式判断，不能把空串当可校验哈希。
    // 不要把这列同时写进 schema.ts 的 CREATE TABLE：新库会先建含列的表，迁移再 ADD COLUMN 直接
    // duplicate column name 报错（v3 已踩过同款坑）。
    sql: [
      `ALTER TABLE users ADD COLUMN password_hash TEXT NOT NULL DEFAULT ''`,
      // 登录按 email 精确查（已有 UNIQUE 索引，这里不重复建）；
      // 注册要判断「已存在但没密码 → 允许设置密码」，靠的就是上面这列的默认值。
      `CREATE INDEX IF NOT EXISTS idx_users_created ON users(created_at)`,
    ],
  },
  {
    version: 6,
    name: "activities_content_code",
    // 活动页从「一张卡片三个字段」升级为长图文攻略页（参照同类站的信息密度）：
    // content 存多段纯文本（渲染走 src/lib/html.ts 的 renderContent，不存 HTML，杜绝 XSS），
    // code 存可一键复制的口令/短链，空串表示这条活动没有口令。
    // 同样不要写进 schema.ts 的 CREATE TABLE：新库先建旧表再由本迁移补列，
    // 两处都写会 duplicate column name（v3 / v5 的教训）。
    sql: [
      `ALTER TABLE activities ADD COLUMN content TEXT NOT NULL DEFAULT ''`,
      `ALTER TABLE activities ADD COLUMN code TEXT NOT NULL DEFAULT ''`,
    ],
  },
  {
    version: 7,
    name: "stat_events_and_daily",
    // 新库由 schema.ts 建表、老库靠本迁移补齐；两边都是 IF NOT EXISTS，
    // 只建新表不改任何既有列，避免 v3/v5 的 duplicate column 坑。
    sql: [
      `CREATE TABLE IF NOT EXISTS stat_events (
         id INTEGER PRIMARY KEY AUTOINCREMENT,
         kind TEXT NOT NULL,
         target_type TEXT NOT NULL,
         target_id INTEGER NOT NULL DEFAULT 0,
         path TEXT NOT NULL DEFAULT '',
         channel_slug TEXT NOT NULL DEFAULT '',
         visitor_key TEXT NOT NULL DEFAULT '',
         source_type TEXT NOT NULL DEFAULT 'direct',
         source TEXT NOT NULL DEFAULT '',
         created_at TEXT NOT NULL)`,
      `CREATE INDEX IF NOT EXISTS idx_stat_events_created ON stat_events (created_at)`,
      `CREATE INDEX IF NOT EXISTS idx_stat_events_target ON stat_events (kind, target_type, target_id, created_at)`,
      `CREATE INDEX IF NOT EXISTS idx_stat_events_visitor ON stat_events (visitor_key, created_at)`,
      `CREATE INDEX IF NOT EXISTS idx_stat_events_channel ON stat_events (channel_slug, created_at)`,
      `CREATE TABLE IF NOT EXISTS stat_daily (
         stat_date TEXT NOT NULL,
         scope TEXT NOT NULL,
         scope_id INTEGER NOT NULL DEFAULT 0,
         pv INTEGER NOT NULL DEFAULT 0,
         uv INTEGER NOT NULL DEFAULT 0,
         clicks INTEGER NOT NULL DEFAULT 0,
         PRIMARY KEY (stat_date, scope, scope_id))`,
      `CREATE INDEX IF NOT EXISTS idx_stat_daily_scope ON stat_daily (scope, scope_id, stat_date)`,
    ],
  },
  {
    version: 8,
    name: "auto_review_log",
    // 全自审审计日志：新库由 schema.ts 建、老库靠本迁移补齐；两边都是 IF NOT EXISTS，
    // 只建新表不改任何既有列，避免 v3/v5 的 duplicate column 坑。
    // applied 字段区分 shadow（只记录未执行，0）与 enforce（真正改了状态，1），
    // 防止「人只看日志」时把 shadow 记录误当成已执行的删除/通过。
    sql: [
      `CREATE TABLE IF NOT EXISTS auto_review_log (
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
         created_at TEXT NOT NULL)`,
      `CREATE INDEX IF NOT EXISTS idx_auto_review_log_time ON auto_review_log(created_at DESC, id DESC)`,
      `CREATE INDEX IF NOT EXISTS idx_auto_review_log_action ON auto_review_log(action, created_at DESC)`,
    ],
  },
  {
    // 人工审核标记：区分「人工 approve/reject 过的帖」与「采集入库/启动复检产生的 status」。
    // defaults.ts 的启动期复检只处理 reviewed_at='' 的帖，避免每次冷启动把人工成果打回 draft。
    // 空串表示从未人工处理；非空为站点时区时间戳（stamp()）。
    version: 9,
    name: "posts_reviewed_at",
    guard: (db) => {
      try {
        db.run("SELECT reviewed_at FROM posts LIMIT 1");
        return true; // 列已存在（手工/并发加过），跳过 ALTER
      } catch {
        return false;
      }
    },
    sql: [`ALTER TABLE posts ADD COLUMN reviewed_at TEXT NOT NULL DEFAULT ''`],
  },
  {
    // 反馈闭环：/feedback?post=<id> 带入的线报 id，运营在后台据此一键撤下。
    // 老库没有该列；guard 探测到已手工加过时跳过 ALTER，避免 duplicate column 让启动失败。
    version: 10,
    name: "feedback_post_id",
    guard: (db) => {
      try {
        db.run("SELECT post_id FROM feedback LIMIT 1");
        return true;
      } catch {
        return false;
      }
    },
    sql: [`ALTER TABLE feedback ADD COLUMN post_id INTEGER NOT NULL DEFAULT 0`],
  },
  {
    // 后台统计多元化：设备大类 / 国内大区 / IPv4 /24 脱敏标签。
    // 三列都是常量默认值的可选维度，值来自 stat-dimensions.ts 的纯函数，
    // 不存完整 IP / UA（沿用 stat_events 的去标识化基线）。
    // 逐列独立 guard/ALTER（单列单迁移语义）：旧版只用 device 做整段 guard，
    // 仅 device 已存在的半列老库会跳过 region/ip_label 补列，导致 POST_DEFAULTS_INDEX_SQL
    // 建 idx_stat_events_ip_label 时抛 no such column: ip_label。
    version: 11,
    name: "stat_events_dimensions",
    sql: [
      `ALTER TABLE stat_events ADD COLUMN device TEXT NOT NULL DEFAULT ''`,
      `ALTER TABLE stat_events ADD COLUMN region TEXT NOT NULL DEFAULT ''`,
      `ALTER TABLE stat_events ADD COLUMN ip_label TEXT NOT NULL DEFAULT ''`,
      `CREATE INDEX IF NOT EXISTS idx_stat_events_ip_label ON stat_events (ip_label, created_at)`,
    ],
    sqlGuards: [
      (db) => hasColumn(db, "stat_events", "device"),
      (db) => hasColumn(db, "stat_events", "region"),
      (db) => hasColumn(db, "stat_events", "ip_label"),
      undefined,
    ],
  },
  {
    // 访客留存键（2026-11-23）。visitor_stable = HMAC(ip|ua|week)：7 天轮换的跨天稳定键——
    // 同一轮换桶内可识别「本周第 N 天活跃」，跨桶不可关联，隐私窗口 ≤7 天；
    // 比「无 day 的 HMAC」长期追踪弱一档。仅 pageview 写入。
    // 单列单迁移 + 单列 guard：合在一条迁移里用联合探测，极端「半列库」会 duplicate column 崩溃启动。
    version: 12,
    name: "stat_events_visitor_stable",
    guard: (db) => {
      try {
        db.run("SELECT visitor_stable FROM stat_events LIMIT 1");
        return true;
      } catch {
        return false;
      }
    },
    sql: [`ALTER TABLE stat_events ADD COLUMN visitor_stable TEXT NOT NULL DEFAULT ''`],
  },
  {
    // 页面点击分布埋点（2026-11-23）。extra = JSON（如 {"g":5,"el":"a"}）：
    // 九宫格桶与元素类别，供点击热力面板；老数据为空串不参与聚合。
    version: 13,
    name: "stat_events_click_extra",
    guard: (db) => {
      try {
        db.run("SELECT extra FROM stat_events LIMIT 1");
        return true;
      } catch {
        return false;
      }
    },
    sql: [`ALTER TABLE stat_events ADD COLUMN extra TEXT NOT NULL DEFAULT ''`],
  },
  {
    // 设备明细三列（2026-11-23，parseDeviceDetail）：型号 / 系统版本 / 浏览器主版本，
    // 全部粗粒度文本（完整 UA 绝不落库）。仅 pageview 写入有意义，其他 kind 为空串。
    // 三列各自单迁移单 guard（v12 终审定下的规矩）。
    version: 14,
    name: "stat_events_device_model",
    guard: (db) => {
      try {
        db.run("SELECT device_model FROM stat_events LIMIT 1");
        return true;
      } catch {
        return false;
      }
    },
    sql: [`ALTER TABLE stat_events ADD COLUMN device_model TEXT NOT NULL DEFAULT ''`],
  },
  {
    version: 15,
    name: "stat_events_device_os",
    guard: (db) => {
      try {
        db.run("SELECT device_os FROM stat_events LIMIT 1");
        return true;
      } catch {
        return false;
      }
    },
    sql: [`ALTER TABLE stat_events ADD COLUMN device_os TEXT NOT NULL DEFAULT ''`],
  },
  {
    version: 16,
    name: "stat_events_device_browser",
    guard: (db) => {
      try {
        db.run("SELECT device_browser FROM stat_events LIMIT 1");
        return true;
      } catch {
        return false;
      }
    },
    sql: [`ALTER TABLE stat_events ADD COLUMN device_browser TEXT NOT NULL DEFAULT ''`],
  },
  {
    // 邮件订阅 + 每日精选发送记录（2026-11-23）。纯 HTTP 下 Web Push/PWA 不可用，
    // 邮件是唯一可主动触达的渠道；CREATE TABLE IF NOT EXISTS 幂等，guard 探表存在。
    version: 17,
    name: "email_subscribers_digest",
    guard: (db) => {
      try {
        db.run("SELECT 1 FROM email_subscribers LIMIT 1");
        return true;
      } catch {
        return false;
      }
    },
    sql: [
      `CREATE TABLE IF NOT EXISTS email_subscribers (
         id INTEGER PRIMARY KEY AUTOINCREMENT,
         email TEXT NOT NULL UNIQUE,
         token TEXT NOT NULL,
         channel_slug TEXT NOT NULL DEFAULT '',
         unsubscribed_at TEXT,
         last_sent_at TEXT,
         created_at TEXT NOT NULL
       )`,
      `CREATE INDEX IF NOT EXISTS idx_email_subscribers_token ON email_subscribers (token)`,
      `CREATE TABLE IF NOT EXISTS digest_runs (
         id INTEGER PRIMARY KEY AUTOINCREMENT,
         digest_date TEXT NOT NULL UNIQUE,
         sent INTEGER NOT NULL DEFAULT 0,
         failed INTEGER NOT NULL DEFAULT 0,
         skipped INTEGER NOT NULL DEFAULT 0,
         detail TEXT NOT NULL DEFAULT '',
         created_at TEXT NOT NULL
       )`,
    ],
  },
  {
    // 双 opt-in 确认时间（2026-11-23）：单 opt-in 允许替他人灌订阅，
    // 且无确认的地址会推高投诉率、拖垮发信域；只有 confirmed_at 非空的才进发送列表。
    version: 18,
    name: "email_subscribers_confirmed",
    guard: (db) => {
      try {
        db.run("SELECT confirmed_at FROM email_subscribers LIMIT 1");
        return true;
      } catch {
        return false;
      }
    },
    sql: [`ALTER TABLE email_subscribers ADD COLUMN confirmed_at TEXT`],
  },
  {
    // 价格可信度标记（2026-11-25）。实测 74 条价格 >1 万元，最高 811293.33
    // 其实是货号「QDB-811293.33」被当成价格；这类异常会把「价格从低到高」排序打乱。
    // 只加标记列、不改任何既有价格数值，展示与排序的取舍留给后续批次（先积累数据）。
    version: 19,
    name: "posts_price_flag",
    guard: (db) => {
      try {
        db.run("SELECT price_flag FROM posts LIMIT 1");
        return true;
      } catch {
        return false;
      }
    },
    sql: [`ALTER TABLE posts ADD COLUMN price_flag TEXT NOT NULL DEFAULT ''`],
  },
  {
    // 用户数据导出/删除审计（U3）。只建表与索引，不写任何历史行；
    // 审计字段不含邮箱原文/IP/UA，email_hmac 由调用方按 USER_DATA_AUDIT_SECRET 生成。
    version: 20,
    name: "user_ops_log",
    guard: (db) => {
      try {
        db.run("SELECT 1 FROM user_ops_log LIMIT 1");
        return true;
      } catch {
        return false;
      }
    },
    sql: [
      `CREATE TABLE IF NOT EXISTS user_ops_log (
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
         created_at TEXT NOT NULL)`,
      `CREATE INDEX IF NOT EXISTS idx_user_ops_log_user_time ON user_ops_log(user_id, created_at DESC, id DESC)`,
      `CREATE INDEX IF NOT EXISTS idx_user_ops_log_op_time ON user_ops_log(operation, created_at DESC)`,
      `CREATE INDEX IF NOT EXISTS idx_user_ops_log_time ON user_ops_log(created_at DESC)`,
    ],
  },
  {
    // 过期时间（方案 §10.2 重订后的 v21）。只加列、不改既有行：
    // 存量回填由 scripts/backfill-expiry.mjs 完成（默认 dry-run）。
    version: 21,
    name: "posts_expires_at",
    guard: (db) => {
      try {
        db.run("SELECT expires_at FROM posts LIMIT 1");
        return true;
      } catch {
        return false;
      }
    },
    sql: [
      `ALTER TABLE posts ADD COLUMN expires_at TEXT NOT NULL DEFAULT ''`,
      // 过期查询用部分索引（方案 §10.2）：只索引有截止时间的已发布帖，控制写放大。
      `CREATE INDEX IF NOT EXISTS idx_posts_expiry ON posts(expires_at) WHERE status = 'published' AND expires_at <> ''`,
    ],
  },
  {
    // 过期置信度（v22）：0 无 / 1 low（仅提示）/ 2 high（可参与「已过期不默认展示」）。
    // 展示端只认 high，避免把「限时」「双11」这类模糊词误判成已过期。
    version: 22,
    name: "posts_expiry_confidence",
    guard: (db) => {
      try {
        db.run("SELECT expiry_confidence FROM posts LIMIT 1");
        return true;
      } catch {
        return false;
      }
    },
    sql: [`ALTER TABLE posts ADD COLUMN expiry_confidence INTEGER NOT NULL DEFAULT 0`],
  },
  {
    // 失效自动评分（v23，2026-11-26）。原计划 v23 是 post_links_link_kind，
    // 但联盟转链批次未开工且已决定不做链接体检，故该编号让给自动失效评分，link_kind 顺延。
    // 三列一起加：分值、依据、打分时刻（用于增量巡检与误判排查）。
    version: 23,
    name: "posts_invalid_score",
    guard: (db) => {
      try {
        db.run("SELECT invalid_score FROM posts LIMIT 1");
        return true;
      } catch {
        return false;
      }
    },
    sql: [
      `ALTER TABLE posts ADD COLUMN invalid_score INTEGER NOT NULL DEFAULT 0`,
      `ALTER TABLE posts ADD COLUMN invalid_reason TEXT NOT NULL DEFAULT ''`,
      `ALTER TABLE posts ADD COLUMN invalid_checked_at TEXT NOT NULL DEFAULT ''`,
      // 巡检只扫「未打分的已发布帖」，用部分索引控制写放大
      `CREATE INDEX IF NOT EXISTS idx_posts_invalid ON posts(invalid_score) WHERE status = 'published'`,
    ],
  },
  {
    // 同款聚合键（方案 §10.2 v24）。只加列不建索引：group_key 由 B2/B3 回填后再一次性建
    // idx_posts_group，避免空键阶段承担写放大；空串表示不参与聚合，展示层不删行、不改 URL。
    version: 24,
    name: "posts_group_key",
    guard: (db) => {
      try {
        db.run("SELECT group_key FROM posts LIMIT 1");
        return true;
      } catch {
        return false;
      }
    },
    sql: [`ALTER TABLE posts ADD COLUMN group_key TEXT NOT NULL DEFAULT ''`],
  },
  {
    // 广告展示位（方案 §10.2 v31）。默认 feed 与既有信息流插位完全一致，
    // 老数据无需回填即可保持原展示位置；后续 C3 按 placement 统计曝光/CTR。
    version: 31,
    name: "ad_slots_placement",
    guard: (db) => {
      try {
        db.run("SELECT placement FROM ad_slots LIMIT 1");
        return true;
      } catch {
        return false;
      }
    },
    sql: [`ALTER TABLE ad_slots ADD COLUMN placement TEXT NOT NULL DEFAULT 'feed'`],
  },
  {
    // 同展示位权重（方案 §10.2 v32）。默认 1 与旧库「按 position 单序」行为兼容，
    // 新增广告位可显式调权；每条迁移只加一列 + 单列 guard（v12 定下的规矩）。
    version: 32,
    name: "ad_slots_weight",
    guard: (db) => {
      try {
        db.run("SELECT weight FROM ad_slots LIMIT 1");
        return true;
      } catch {
        return false;
      }
    },
    sql: [`ALTER TABLE ad_slots ADD COLUMN weight INTEGER NOT NULL DEFAULT 1`],
  },
  {
    // 完整来源 IP（用户授权：仅后台安全审计/来源定位，随 stat_events 保留 180 天）。
    // 单列单迁移 + 单列 guard（v12 定下的规矩）；只加列不建索引：后台按时间窗口小样本查询，
    // created_at 现有索引足够，ip_full 不进索引避免给高频写入增加写放大。
    version: 33,
    name: "stat_events_ip_full",
    guard: (db) => {
      try {
        db.run("SELECT ip_full FROM stat_events LIMIT 1");
        return true;
      } catch {
        return false;
      }
    },
    sql: [`ALTER TABLE stat_events ADD COLUMN ip_full TEXT NOT NULL DEFAULT ''`],
  },
  {
    // 干净点击口径（2026-12-03）：历史明细不回滚，新增行用 is_clean=1 标识，
    // 后台/热榜改读干净口径；老行默认 0 继续服务历史累计说明。
    version: 34,
    name: "link_clicks_is_clean",
    guard: (db) => {
      try {
        db.run("SELECT is_clean FROM link_clicks LIMIT 1");
        return true;
      } catch {
        return false;
      }
    },
    sql: [`ALTER TABLE link_clicks ADD COLUMN is_clean INTEGER NOT NULL DEFAULT 0`],
  },
  {
    version: 35,
    name: "post_links_clicks_clean",
    guard: (db) => {
      try {
        db.run("SELECT clicks_clean FROM post_links LIMIT 1");
        return true;
      } catch {
        return false;
      }
    },
    sql: [`ALTER TABLE post_links ADD COLUMN clicks_clean INTEGER NOT NULL DEFAULT 0`],
  },
  {
    version: 36,
    name: "posts_pv_clean",
    guard: (db) => {
      try {
        db.run("SELECT pv_clean FROM posts LIMIT 1");
        return true;
      } catch {
        return false;
      }
    },
    sql: [`ALTER TABLE posts ADD COLUMN pv_clean INTEGER NOT NULL DEFAULT 0`],
  },
  {
    // 同帖反馈者去重（2026-12-05）：满 2 个不同 reporter_key 才把帖子转入人工审核。
    // 只存 HMAC 摘要，不存 IP/UA 原文；建表 IF NOT EXISTS + guard 探表，幂等。
    version: 37,
    name: "feedback_reports_dedupe",
    guard: (db) => {
      try {
        db.run("SELECT 1 FROM feedback_reports LIMIT 1");
        return true;
      } catch {
        return false;
      }
    },
    sql: [
      `CREATE TABLE IF NOT EXISTS feedback_reports (
         id INTEGER PRIMARY KEY AUTOINCREMENT,
         post_id INTEGER NOT NULL,
         reporter_key TEXT NOT NULL,
         feedback_id INTEGER NOT NULL DEFAULT 0,
         created_at TEXT NOT NULL,
         UNIQUE (post_id, reporter_key)
       )`,
      `CREATE INDEX IF NOT EXISTS idx_feedback_reports_post ON feedback_reports (post_id)`,
    ],
  },
  {
    // 找回密码：登录/注册验证码与重置码必须用途隔离，否则知道邮箱即可拿登录码改密码。
    // 老库补列；新库也由本迁移补（不要写进 schema.ts，避免 duplicate column）。
    version: 38,
    name: "login_codes_purpose",
    guard: (db) => {
      try {
        db.run("SELECT purpose FROM login_codes LIMIT 1");
        return true;
      } catch {
        return false;
      }
    },
    sql: [
      `ALTER TABLE login_codes ADD COLUMN purpose TEXT NOT NULL DEFAULT 'login'`,
      `CREATE INDEX IF NOT EXISTS idx_login_codes_purpose ON login_codes (email, purpose, used, expires_at)`,
    ],
  },
  {
    // 重置成功后吊销旧会话：payload 带 epoch，与 users.auth_epoch 逐字比对。
    version: 39,
    name: "users_auth_epoch",
    guard: (db) => {
      try {
        db.run("SELECT auth_epoch FROM users LIMIT 1");
        return true;
      } catch {
        return false;
      }
    },
    sql: [`ALTER TABLE users ADD COLUMN auth_epoch INTEGER NOT NULL DEFAULT 0`],
  },
  {
    // 第三方登录绑定：只存平台 uid 与本站 user_id，不存令牌或平台密码。
    version: 40,
    name: "user_oauth_bindings",
    guard: (db) => {
      try {
        db.run("SELECT provider_uid FROM user_oauth LIMIT 1");
        return true;
      } catch {
        return false;
      }
    },
    sql: [
      `CREATE TABLE IF NOT EXISTS user_oauth (
         id INTEGER PRIMARY KEY AUTOINCREMENT,
         user_id INTEGER NOT NULL,
         provider TEXT NOT NULL,
         provider_uid TEXT NOT NULL,
         created_at TEXT NOT NULL,
         UNIQUE(provider, provider_uid)
       )`,
      `CREATE INDEX IF NOT EXISTS idx_user_oauth_user ON user_oauth (user_id)`,
    ],
  },
  {
    // 官方活动标记（2026-12-10）：活动页新增「官方」筛选，平台分类保持不变。
    // 单列单迁移 + 单列 guard（v12 定下的规矩）；历史行默认 0（非官方），不回填。
    // 不要写进 schema.ts 的 CREATE TABLE（与 v6 的 content/code 同款），否则新库 duplicate column。
    version: 41,
    name: "activities_official",
    guard: (db) => {
      try {
        db.run("SELECT official FROM activities LIMIT 1");
        return true;
      } catch {
        return false;
      }
    },
    sql: [`ALTER TABLE activities ADD COLUMN official INTEGER NOT NULL DEFAULT 0`],
  },
  {
    // 删除指纹黑名单（2026-12-14）：物理删帖时把 fingerprint 记进来，入库前命中即跳过。
    // 没有这张表时，删掉的「商品不在推广中」帖会被 cjx8 每分钟采集原样重新入库，
    // 形成删-采-删循环（2026-12-13 实测）。fingerprint 口径与 ingest.ts 的 fingerprint() 一致。
    version: 42,
    name: "deleted_fingerprints",
    guard: (db) => {
      try {
        db.run("SELECT fingerprint FROM deleted_fingerprints LIMIT 1");
        return true;
      } catch {
        return false;
      }
    },
    sql: [
      `CREATE TABLE IF NOT EXISTS deleted_fingerprints (
         fingerprint TEXT PRIMARY KEY,
         reason TEXT NOT NULL DEFAULT '',
         deleted_at TEXT NOT NULL
       )`,
    ],
  },
  {
    // 可结算转链标记（2026-12-16）：59bde7b 在 feedSelect 里用 EXISTS(post_links) 当排序键，
    // SQLite 无法走索引，20k/30k 行实测慢 50-100 倍（全量扫 + TEMP B-TREE）。
    // 物化成 posts.monetizable 列，列表默认排序即可直接命中索引；索引与触发器在
    // POST_DEFAULTS_INDEX_SQL 里幂等创建（新库/老库都生效）。
    // guard 只管补列（列已存在时跳过 ALTER），存量回填放进 unguardedSql：
    // 即使新库/半列老库已有 monetizable 列使 guard 命中，幂等 UPDATE 也照常执行，避免排序退化。
    version: 43,
    name: "posts_monetizable",
    guard: (db) => hasColumn(db, "posts", "monetizable"),
    sql: [`ALTER TABLE posts ADD COLUMN monetizable INTEGER NOT NULL DEFAULT 0`],
    unguardedSql: [
      `UPDATE posts SET monetizable = 1
        WHERE EXISTS (SELECT 1 FROM post_links l WHERE l.post_id = posts.id AND l.provider <> '')`,
    ],
  },
  {
    // 后台统计/日聚合按 (kind, created_at) 窗口过滤需要复合索引：既有 idx_stat_events_target
    // 的 created_at 排在第 4 列，优化器只能按 kind 扫全部行再过滤时间（400k 行合成库实测
    // statOverview 53.5→19.0ms、aggSite 65.0→21.9ms）。
    // 不改已发布的 v7（老库 schema_migrations 已记 v7，改了不会重跑）；新迁移无 guard，
    // 且 CREATE INDEX IF NOT EXISTS 幂等：新库 SCHEMA_SQL 已建则 no-op，老库（v43 及更早）
    // 启动时必应用本条补齐索引，不会因 guard 命中跳过整段 sql。
    version: 44,
    name: "stat_events_kind_time_index",
    sql: [`CREATE INDEX IF NOT EXISTS idx_stat_events_kind_time ON stat_events (kind, created_at)`],
  },
  {
    // 评论正文链接（2026-12-23）：独立表存放评论内链接的 raw/target/provider/label，
    // 与 post_links 完全隔离（不触发 posts.monetizable、不进主 CTA）。
    // 新库 SCHEMA_SQL 已建表，IF NOT EXISTS 幂等；老库启动时在此补建，无需 guard。
    version: 45,
    name: "comment_links",
    sql: [
      `CREATE TABLE IF NOT EXISTS comment_links (
         id INTEGER PRIMARY KEY AUTOINCREMENT,
         comment_id INTEGER NOT NULL,
         post_id INTEGER NOT NULL,
         slot INTEGER NOT NULL DEFAULT 0,
         raw_url TEXT NOT NULL,
         target_url TEXT NOT NULL DEFAULT '',
         provider TEXT NOT NULL DEFAULT '',
         label TEXT NOT NULL DEFAULT ''
       )`,
      `CREATE UNIQUE INDEX IF NOT EXISTS uq_comment_links_slot ON comment_links (comment_id, slot)`,
      `CREATE INDEX IF NOT EXISTS idx_comment_links_post ON comment_links (post_id)`,
    ],
  },
  {
    // 统计事件真人判定标记（2026-12-24）：v46 前历史行无 clean 判定，默认 0（保守），
    // 后台「今日真人 UV」只统计 is_clean=1；新增 pageview 由 PV 宽窗口标注 is_clean。
    // 按 v33 范式单列单迁移 + 单列 guard；与 v34/v35/v36 一样不写进 SCHEMA_SQL，
    // 新库与老库统一经本迁移补列；已有该列的半列库 guard 命中后跳过 ALTER。
    version: 46,
    name: "stat_events_is_clean",
    guard: (db) => {
      try {
        db.run("SELECT is_clean FROM stat_events LIMIT 1");
        return true;
      } catch {
        return false;
      }
    },
    sql: [`ALTER TABLE stat_events ADD COLUMN is_clean INTEGER NOT NULL DEFAULT 0`],
  },
  {
    // 历史行回填（2026-12-24）：v46 补列时默认 0 使升级前的当日 pageview 全被排除在
    // 「今日真人 UV」外（实测上线瞬间 4681 UV 只显示 11）。一次性把补列后的存量行
    // 回填为 1（视为既有口径真人），之后新写入的 pageview 由 PV 宽窗口显式标 is_clean。
    // 只随迁移首次执行一次，UPDATE 幂等；不改已发布的 v46。
    version: 47,
    name: "stat_events_is_clean_backfill",
    sql: [`UPDATE stat_events SET is_clean = 1 WHERE is_clean = 0`],
  },
  {
    version: 48,
    name: "push_subscription_preferences",
    sql: [
      `ALTER TABLE push_subscriptions ADD COLUMN quiet_start TEXT NOT NULL DEFAULT ''`,
      `ALTER TABLE push_subscriptions ADD COLUMN quiet_end TEXT NOT NULL DEFAULT ''`,
      `ALTER TABLE push_subscriptions ADD COLUMN merge_window_sec INTEGER NOT NULL DEFAULT 0`,
    ],
    sqlGuards: [
      (db) => hasColumn(db, "push_subscriptions", "quiet_start"),
      (db) => hasColumn(db, "push_subscriptions", "quiet_end"),
      (db) => hasColumn(db, "push_subscriptions", "merge_window_sec"),
    ],
  },
];

/** 单列探测：sql.js 兼容层下 guard 用 db.run("SELECT ...") 触发「列不存在」异常 */
function hasColumn(db: Database, table: string, column: string): boolean {
  try {
    db.run(`SELECT ${column} FROM ${table} LIMIT 1`);
    return true;
  } catch {
    return false;
  }
}

const CREATE_MIGRATIONS_TABLE = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  applied_at TEXT NOT NULL
);`;

function appliedVersions(db: Database): Set<number> {
  const versions = new Set<number>();
  const stmt = db.prepare("SELECT version FROM schema_migrations");
  try {
    while (stmt.step()) versions.add(Number(stmt.getAsObject().version));
  } finally {
    stmt.free();
  }
  return versions;
}

/** 清单自检：版本号必须是正整数且不重复，否则「已应用」的记录会指错迁移 */
function checkPlan(migrations: Migration[]) {
  const seen = new Set<number>();
  for (const migration of migrations) {
    if (!Number.isInteger(migration.version) || migration.version < 1) {
      throw new Error(`迁移版本号必须是正整数，收到 v${migration.version}`);
    }
    if (seen.has(migration.version)) {
      throw new Error(`迁移版本号重复：v${migration.version}（${migration.name}）`);
    }
    seen.add(migration.version);
  }
}

/**
 * 执行所有未应用的迁移，返回本次实际应用的版本号。
 *
 * 事务：sql.js 用 `db.run("BEGIN")` / `db.run("COMMIT")` / `db.run("ROLLBACK")`，
 * 每条迁移独立事务——失败只回滚这一条，然后抛错让进程启动失败，绝不留半成品结构。
 */
export async function runMigrations(db: Database): Promise<{ applied: number[] }> {
  db.run(CREATE_MIGRATIONS_TABLE);
  checkPlan(MIGRATIONS);

  const done = appliedVersions(db);
  const pending = [...MIGRATIONS]
    .sort((a, b) => a.version - b.version)
    .filter((migration) => !done.has(migration.version));

  const applied: number[] = [];
  for (const migration of pending) {
    db.run("BEGIN");
    try {
      // guard 命中时跳过整段 sql；未命中时按 sqlGuards 逐句独立探测，
      // 保证多列 ALTER 不会因为其中一列已存在而跳过其余列。
      if (!migration.guard || !migration.guard(db)) {
        for (let i = 0; i < migration.sql.length; i++) {
          const sqlGuard = migration.sqlGuards?.[i];
          if (sqlGuard && sqlGuard(db)) continue;
          db.run(migration.sql[i]);
        }
      }
      // 存量回填等幂等语句不受 guard 影响，与补列在同一事务内执行。
      for (const statement of migration.unguardedSql ?? []) db.run(statement);
      db.run("INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)", [
        migration.version,
        migration.name,
        new Date().toISOString(),
      ]);
      db.run("COMMIT");
    } catch (err) {
      db.run("ROLLBACK");
      const reason = err instanceof Error ? err.message : String(err);
      throw new Error(
        `数据库迁移 v${migration.version}（${migration.name}）失败，已回滚：${reason}`
      );
    }
    applied.push(migration.version);
    console.info(
      JSON.stringify({ event: "migration", version: migration.version, name: migration.name })
    );
  }
  return { applied };
}
