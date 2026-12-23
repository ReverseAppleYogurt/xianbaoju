import type { Database } from "sql.js";

/**
 * 演示数据下线（上线前 P0）。
 *
 * 早期为了撑场面，用 seed 数据 + 3 个 demo 源填了十几个频道；这些内容不能带到线上，
 * 否则会被搜索引擎当成真实线报收录。清理只做一次，标记写进 `channels_meta.demo_purged`，
 * 之后 `ensureDefaults` 不再创建 demo 源。
 *
 * 这里刻意不依赖项目里其他模块（也不做扩展名导入），这样单测可以直接跑：
 * `node --experimental-strip-types` 不做扩展名补全，import 了 `./detail-text` 之类的模块就崩。
 */

const DEMO_POSTS = `SELECT id FROM posts WHERE fingerprint LIKE 'seed-%' OR source_name LIKE '演示源%'`;

/** 顺序敏感：先清依赖 post_id 的行，再删帖子，最后删源与运行记录 */
export const PURGE_DEMO_SQL = [
  `DELETE FROM post_links WHERE post_id IN (${DEMO_POSTS})`,
  `DELETE FROM link_clicks WHERE post_id IN (${DEMO_POSTS})`,
  `DELETE FROM comment_links WHERE post_id IN (${DEMO_POSTS})`,
  `DELETE FROM comments WHERE post_id IN (${DEMO_POSTS})`,
  `DELETE FROM favorites WHERE post_id IN (${DEMO_POSTS})`,
  `DELETE FROM read_marks WHERE post_id IN (${DEMO_POSTS})`,
  `DELETE FROM push_logs WHERE post_id IN (${DEMO_POSTS})`,
  `DELETE FROM posts WHERE fingerprint LIKE 'seed-%' OR source_name LIKE '演示源%'`,
  `DELETE FROM source_runs WHERE source_id IN (SELECT id FROM sources WHERE name LIKE '演示源%')`,
  `DELETE FROM sources WHERE name LIKE '演示源%'`,
];

export function metaGet(db: Database, key: string): string {
  const stmt = db.prepare("SELECT v FROM channels_meta WHERE k = ?");
  stmt.bind([key]);
  const value = stmt.step() ? String(stmt.getAsObject().v ?? "") : "";
  stmt.free();
  return value;
}

export function metaSet(db: Database, key: string, value: string) {
  db.run("INSERT OR REPLACE INTO channels_meta (k, v) VALUES (?, ?)", [key, value]);
}

/** 一次性清理：已有标记则直接返回（幂等，可在每次启动时无条件调用） */
export function purgeDemoOnce(db: Database): { posts: number; sources: number } {
  if (metaGet(db, "demo_purged") === "1") return { posts: 0, sources: 0 };
  const count = (sql: string) => Number(db.exec(sql)[0]?.values?.[0]?.[0] ?? 0);
  const posts = count(
    `SELECT COUNT(*) FROM posts WHERE fingerprint LIKE 'seed-%' OR source_name LIKE '演示源%'`
  );
  const sources = count(`SELECT COUNT(*) FROM sources WHERE name LIKE '演示源%'`);
  // 老库/精简夹具可能还没有 comment_links（migration v45 才建）：跳过该表清理语句，
  // 其余表照常清理；生产启动链路里迁移先于 purge，表必然存在。
  const hasCommentLinks = count(
    `SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'comment_links'`
  );
  for (const sql of PURGE_DEMO_SQL) {
    if (!hasCommentLinks && sql.includes("comment_links")) continue;
    db.run(sql);
  }
  metaSet(db, "demo_purged", "1");
  if (posts || sources) {
    console.log(`[seed] 演示数据已下线：内容 ${posts} 条、演示源 ${sources} 个`);
  }
  return { posts, sources };
}
