import fs from "node:fs";
import path from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";
import type { Database } from "sql.js";
import { POST_DEFAULTS_INDEX_SQL, SCHEMA_SQL } from "./schema";
import { installFts, setFtsReady } from "./fts";
import { ensureDefaults } from "./defaults";
import { purgeDemoOnce } from "./demo-purge";
import { runMigrations } from "./migrations";
import { seedDatabase } from "./seed";
import { invalidateReadCache } from "./cache";
import { closeGeo } from "./geoip";
import { type SqlJsCompat, openDatabase } from "./sqlite-driver";

/**
 * 数据层：better-sqlite3 + WAL（原先是 sql.js 内存库）。
 *
 * 迁移原因（POC 实测，scripts/poc-better-sqlite3.mjs）：
 * | 指标 | sql.js | better-sqlite3 |
 * |---|---|---|
 * | 单条写入 | 6.53ms（每次 insert 后整库 export + 写盘） | 0.231ms（WAL 追加） |
 * | 每次落盘字节 | **22.28 MB**（整库） | **53.5 KB**（增量） |
 * | listPosts | 12.8ms | 6.9ms |
 * | FTS 结果 | — | 与 sql.js 完全一致（3 个查询分数差 0） |
 * 写放大差距 **416×**，且随库增长线性恶化（库已 21MB，39 个源每天约 265 轮）。
 *
 * 上层 96 处 sql.js 调用点通过 `sqlite-driver.ts` 的兼容层零改动运行。
 */
type Store = {
  db: Database; // 兼容层伪装成 sql.js 的 Database，供 defaults/fts/seed/migrations 使用
  compat: SqlJsCompat;
  timer: ReturnType<typeof setTimeout> | null;
  file: string; // 本 store 打开的库文件（动态解析），flush/checkpoint 与排障都以它为准
};

const globalStore = globalThis as unknown as { __zhxb?: Promise<Store> };

/**
 * proxy 层只读句柄（src/proxy.ts 挂到 globalThis）的最小结构声明。
 * 这里只做类型描述并显式释放，不反向 import proxy.ts，避免循环依赖；
 * 冷却/告警状态与句柄同生命周期，换库时必须一并清零。
 */
const globalProxyDb = globalThis as unknown as {
  __zhxbProxyDb?: { close(): void };
  __zhxbProxyDbCooldownUntil?: number;
  __zhxbProxyDbWarn?: unknown;
};

/**
 * 采集写批次：只在**当前异步调用链**内抑制逐条缓存失效，结束时统一失效一次。
 *
 * 不能用裸全局计数：一轮采集跨多次 await（抓取/转链/推送，最长十几分钟），
 * 全局标志会让同一时段的后台改状态、评论、收藏等并发写全部跳过失效，
 * 等于把「写后立即可见」整段丢掉。AsyncLocalStorage 按请求上下文隔离，
 * 上下文结束即自动失效，不需要手工清零，也不会残留。
 */
const globalBatch = globalThis as unknown as {
  __zhxbWriteBatch?: AsyncLocalStorage<number>;
};

function batchStorage(): AsyncLocalStorage<number> {
  if (!globalBatch.__zhxbWriteBatch) {
    globalBatch.__zhxbWriteBatch = new AsyncLocalStorage<number>();
  }
  return globalBatch.__zhxbWriteBatch;
}

function writeBatching(): boolean {
  return (batchStorage().getStore() ?? 0) > 0;
}

/** withWriteBatch(fn) 内的写只落盘，fn 结束（含抛错）后统一失效一次读缓存 */
export async function withWriteBatch<T>(fn: () => Promise<T>): Promise<T> {
  const storage = batchStorage();
  const depth = storage.getStore() ?? 0;
  return storage.run(depth + 1, async () => {
    try {
      return await fn();
    } finally {
      // 保持硬失效语义（写后立即可见 + queries.test 批次契约）。批次后的访客体感
      // 由 ingest.ts 在批次结束调用的 prewarmHotReads() 兜底：后台立即重建热门查询，
      // 下一个访客大概率命中热缓存，不再硬扛整页重建（2027-01-01 生产实测 ~1.8s）。
      if (depth === 0) invalidateReadCache();
    }
  });
}

export const DB_PATH = process.env.DB_PATH
  ? path.resolve(process.env.DB_PATH)
  : path.join(process.cwd(), "data", "zhxb.db");
export const DATA_DIR = path.dirname(DB_PATH);

/**
 * 每次建库时动态解析 DB 路径（node --test 的 TS 文件在同一进程内顺序执行，
 * 模块常量 DB_PATH 只会被第一个 import db 的测试文件定格——同进程后续文件
 * 设置的 DB_PATH 会被忽略，导致多文件共用第一个文件的库文件、测试间数据
 * 串库（2026-12-31 cjx8 数据保护轮实测：delete-post-fingerprint 读到前序
 * 文件的指纹行）。测试在 before() 里设置 DB_PATH 后才首次触发建库，
 * 动态解析让每个文件拿到自己的路径；生产 env 恒定，行为不变。
 */
function resolveDbPath(): string {
  return process.env.DB_PATH
    ? path.resolve(process.env.DB_PATH)
    : path.join(process.cwd(), "data", "zhxb.db");
}

/** 慢查询阈值（ms），可用 SLOW_QUERY_MS 环境变量覆盖；只记 SQL 模板，不落绑定参数（可能含隐私） */
const SLOW_MS_ENV = Number(process.env.SLOW_QUERY_MS || 50);
const SLOW_MS = Number.isFinite(SLOW_MS_ENV) && SLOW_MS_ENV > 0 ? SLOW_MS_ENV : 50;

function isSlow(ms: number): boolean {
  return Number.isFinite(ms) && ms >= SLOW_MS;
}

function logSlowQuery(ms: number, sql: string, rows?: number) {
  const entry: { event: string; ms: number; sql: string; rows?: number } = {
    event: "slow_query",
    ms: Math.round(ms),
    sql: sql.replace(/\s+/g, " ").slice(0, 120),
  };
  if (rows !== undefined) entry.rows = rows;
  console.warn(JSON.stringify(entry));
}

async function createStore(): Promise<Store> {
  const dbFile = resolveDbPath();
  fs.mkdirSync(path.dirname(dbFile), { recursive: true });

  // 文件不存在时 better-sqlite3 会创建一个空库，与 sql.js 的 `new Database()` 等价
  const compat = openDatabase(dbFile);
  const db = compat as unknown as Database;

  db.run(SCHEMA_SQL);

  // 能否种演示数据只看 posts：契约/E2E 的服务端会复制主库做临时库，
  // 主库有 11 个内置频道但 posts=0，旧判断 `channels===0 && posts===0` 恒为 false，
  // 导致 SEED_DEMO=1 永远不生效、契约与 E2E 拿不到任何已发布帖子（2026-11-19 实测）。
  // 生产不设 SEED_DEMO，所以这条放宽只影响显式要求演示数据的联调/E2E 场景。
  const shouldSeed = countRows(db, "posts") === 0;

  // 结构迁移在建表之后、任何默认值/数据写入之前：ensureColumn 只能补列，
  // 改列/改名只能靠这里的版本化迁移，且必须保证后续代码看到的是最终结构。
  await runMigrations(db);

  // 全文索引：先建表/触发器并注册 cjk_tokens()，之后的所有写入（含种子数据）都会同步进索引
  installFts(db);
  // 补列、建内置频道与采集源，并执行一次 purgeDemoOnce()（一次性标记写进 channels_meta）
  ensureDefaults(db);
  // 依赖补列的索引只能放在这里：SCHEMA_SQL 执行时老库还没有 is_broken / checked_at
  db.run(POST_DEFAULTS_INDEX_SQL);

  const store: Store = { db, compat, timer: null, file: dbFile };

  // 演示数据默认**不**写入：只有显式 SEED_DEMO=1（本地联调 / e2e / smoke）才种。
  // 否则新部署第一个请求就会把 seed-* 假内容写进库，且清理标记早已置位、永远清不掉（历史 P0）。
  if (shouldSeed && process.env.SEED_DEMO === "1") {
    seedDatabase(db);
  }

  // 清理必须排在 seed 之后：ensureDefaults 已先调用 purgeDemoOnce 置位，
  // 这里对新建的 seed-* 不会再清；生产库则借此兜底清理遗留演示数据。
  purgeDemoOnce(db);

  flush(store);
  return store;
}

function countRows(db: Database, table: string): number {
  return Number(db.exec(`SELECT COUNT(*) FROM ${table}`)[0]?.values?.[0]?.[0] ?? 0);
}

/**
 * WAL 模式下写入在 commit 时已经落到 WAL 文件（不会丢），这里只做 checkpoint：
 * 把 WAL 合并回主库并截断，避免 WAL 无限增长。不再有「整库导出 + 重写」。
 */
function flush(store: Store) {
  const started = performance.now();
  store.compat.checkpoint();
  let bytes = 0;
  try {
    // 主库文件大小（checkpoint 后即为真实占用）；以 store 自己的 file 为准，
    // 避免 node --test 同进程多文件时读到模块常量 DB_PATH（别人的库）
    bytes = fs.statSync(store.file).size;
  } catch {
    bytes = 0;
  }
  console.info(
    JSON.stringify({
      event: "flush",
      mode: "wal-checkpoint",
      ms: Math.round(performance.now() - started),
      bytes,
    })
  );
}

export function persist(store: Store) {
  if (store.timer) clearTimeout(store.timer);
  // WAL 下数据已持久，这里只是把 checkpoint 延后合并，避免高频写入时反复同步
  store.timer = setTimeout(() => {
    store.timer = null;
    try {
      flush(store);
    } catch (err) {
      console.error("[db] checkpoint 失败", err);
    }
  }, 300);
}

export function getStore(): Promise<Store> {
  if (!globalStore.__zhxb) {
    const pending = createStore();
    globalStore.__zhxb = pending;
    // 首败的 Promise 会被永久缓存：之后所有请求都拿到同一个 reject，
    // 即使库文件权限/SQL 错误已经修好也必须重启进程才能恢复。失败即清空，下次重试。
    pending.catch(() => {
      if (globalStore.__zhxb === pending) globalStore.__zhxb = undefined;
    });
  }
  return globalStore.__zhxb;
}

/** 立即落盘：批量写入（如采集一轮）结束后调用，避免进程被杀丢数据 */
export async function flushNow(): Promise<void> {
  const store = await getStore();
  if (store.timer) {
    clearTimeout(store.timer);
    store.timer = null;
  }
  flush(store);
}

/**
 * 关闭连接并清掉进程内缓存。
 *
 * better-sqlite3 持有真实文件句柄（WAL 下还有 `-wal` / `-shm`），不 close 就删库文件
 * 在 Windows 上会报 `EBUSY: resource busy or locked`（sql.js 是内存库所以以前没有这个问题）。
 * 测试的 cleanup、以及优雅退出的场景都需要它。
 */
export async function closeStore(): Promise<void> {
  // 批次状态按异步上下文自动回收；这里显式重置 ALS 实例，避免跨库复用残留上下文
  globalBatch.__zhxbWriteBatch = undefined;
  // 2026-11-16 二轮评审：索引状态与读缓存即使「无 pending store」也要清零——
  // 例如 store 创建失败后 pending 已被清空但 isFtsReady/读缓存仍有残留。
  // 必须在 early return 之前做，否则这几项在异常路径下永远清不掉。
  setFtsReady(false);
  invalidateReadCache();
  // GeoIP 句柄与索引/读缓存同属跨请求单例：换库/测试隔离时必须释放，
  // 否则 close 后 lookup 会抛 CLOSED，或新库仍命中旧实例（人工规则：closeStore 显式清零）。
  closeGeo();
  // 其余跨请求单例缓存也必须在换库时清零，否则词表/规则最长旧值 10 分钟/5 秒，
  // 限流桶、锁、验证码失败计数与 SSE 每 IP 计数会跨库残留（manual 规则要求 closeStore 显式清零）。
  // 这里只取 globalThis 的本地视图逐个 delete，不 import 这些模块，避免反向 import db.ts 形成循环依赖。
  const g = globalThis as unknown as Record<string, unknown>;
  delete g.__zhxbPushRulesCache; // src/lib/push.ts：推送规则缓存
  delete g.__zhxbSuggestDict; // src/lib/suggest.ts：建议词表
  delete g.__zhxbQuerySeen; // src/lib/suggest.ts：搜索词去重
  delete g.__zhxbRl; // src/lib/ratelimit.ts：限流桶
  delete g.__zhxbRlLruEvictions; // src/lib/ratelimit.ts：LRU 淘汰计数
  delete g.__zhxbRlLruWarnAt; // src/lib/ratelimit.ts：LRU 告警时间戳
  delete g.__zhxbLocks; // src/lib/lock.ts：进程内锁表
  delete g.__zhxbCaptchaFail; // src/lib/captcha-backoff.ts：验证码失败退避计数
  delete g.__zhxbSsePerIp; // src/app/api/feed/stream/route.ts：SSE 每 IP 计数
  delete g.__zhxbBus; // src/lib/bus.ts：SSE 事件总线监听器集合
  delete g.__zhxbPvBehavior; // src/lib/stat-collect.ts：PV 60s 行为窗口
  delete g.__zhxbPvHuman; // src/lib/stat-collect.ts：PV 10min 真人宽窗口
  delete g.__zhxbClickBehavior; // src/lib/stat-collect.ts：点击 60s 行为窗口
  // proxy 只读句柄与 store 同属跨请求单例：换库/测试隔离时必须 close 并摘掉，
  // 否则 proxy 仍打旧库文件（Windows 上还会删库 EBUSY）。清理必须在 early return 之前。
  const proxyHandle = globalProxyDb.__zhxbProxyDb;
  if (proxyHandle) {
    delete globalProxyDb.__zhxbProxyDb;
    try {
      proxyHandle.close();
    } catch (err) {
      console.error("[db] 关闭 proxy 只读连接失败", err);
    }
  }
  delete globalProxyDb.__zhxbProxyDbCooldownUntil;
  delete globalProxyDb.__zhxbProxyDbWarn;
  const pending = globalStore.__zhxb;
  if (!pending) return;
  globalStore.__zhxb = undefined;
  // 索引状态挂在 globalThis 上，关库后必须清零：否则下次建新库时 isFtsReady()
  // 仍是 true，查询侧会去打一个不存在的 posts_fts，LIKE 回退也永远不会触发。
  // 读缓存（globalThis.__zhxbCache，TTL 5–30s）此前未在关库时清，换库/重建后
  // 到 TTL 到期前会读到旧库结果（2026-11-16 扫描 L1）。两者均已在上方无条件清除。
  try {
    const store = await pending;
    if (store.timer) clearTimeout(store.timer);
    store.compat.checkpoint();
    store.compat.close();
  } catch (err) {
    console.error("[db] 关闭连接失败", err);
  }
}

export async function all<T = Record<string, unknown>>(
  sql: string,
  params: unknown[] = []
): Promise<T[]> {
  const { db } = await getStore();
  const stmt = db.prepare(sql);
  const started = performance.now();
  try {
    stmt.bind(params as never);
    const rows: T[] = [];
    while (stmt.step()) rows.push(stmt.getAsObject() as unknown as T);
    const ms = performance.now() - started;
    if (isSlow(ms)) logSlowQuery(ms, sql, rows.length);
    return rows;
  } finally {
    stmt.free();
  }
}

export async function one<T = Record<string, unknown>>(
  sql: string,
  params: unknown[] = []
): Promise<T | undefined> {
  const rows = await all<T>(sql, params);
  return rows[0];
}

export async function run(sql: string, params: unknown[] = []): Promise<void> {
  const store = await getStore();
  const started = performance.now();
  store.db.run(sql, params as never);
  const ms = performance.now() - started;
  if (isSlow(ms)) logSlowQuery(ms, sql);
  persist(store);
  // 采集批次内不逐条清缓存：一轮几百次 insert 会让全站读缓存命中率归零
  if (!writeBatching()) invalidateReadCache();
}

export async function insert(sql: string, params: unknown[] = []): Promise<number> {
  const store = await getStore();
  const started = performance.now();
  store.db.run(sql, params as never);
  const ms = performance.now() - started;
  if (isSlow(ms)) logSlowQuery(ms, sql);
  persist(store);
  if (!writeBatching()) invalidateReadCache();
  const res = store.db.exec("SELECT last_insert_rowid() AS id");
  return Number(res[0]?.values?.[0]?.[0] ?? 0);
}

/**
 * 点击类高频写入（pv / link_clicks / clicks 计数）专用：只落盘、不清读缓存。
 *
 * 这些写入不改变列表内容，但一次 /go 点击会写 3 次；如果每次都 invalidateReadCache()，
 * 相当于「任何人点一次链接，全站列表与排行缓存立刻失效」，高峰下缓存等于不存在。
 */
export async function runNoCache(sql: string, params: unknown[] = []): Promise<void> {
  const store = await getStore();
  const started = performance.now();
  store.db.run(sql, params as never);
  const ms = performance.now() - started;
  if (isSlow(ms)) logSlowQuery(ms, sql);
  persist(store);
}

/** 原子 UPDATE 专用：返回受影响行数，调用方以 changes===1 判定「抢占成功」 */
export async function runWithChanges(sql: string, params: unknown[] = []): Promise<number> {
  const store = await getStore();
  const started = performance.now();
  const changes = store.compat.runChanges(sql, params);
  const ms = performance.now() - started;
  if (isSlow(ms)) logSlowQuery(ms, sql);
  persist(store);
  if (!writeBatching()) invalidateReadCache();
  return changes;
}

/**
 * 原子「占坑并读回」：UPDATE ... RETURNING 必须在同一条语句里完成，
 * 否则 answer 空间小的挑战（算术题只有 90 种）可被并发提交爆破。
 */
export async function runReturningOne<T = Record<string, unknown>>(
  sql: string,
  params: unknown[] = []
): Promise<T | undefined> {
  const store = await getStore();
  const started = performance.now();
  const row = store.compat.raw.prepare(sql).get(...(params as never[])) as T | undefined;
  const ms = performance.now() - started;
  if (isSlow(ms)) logSlowQuery(ms, sql, row ? 1 : 0);
  persist(store);
  if (!writeBatching()) invalidateReadCache();
  return row;
}

/**
 * 同步事务：回调内只允许同步 db.run(...)，**禁止 await**。
 *
 * 旧实现 `BEGIN → 每张图一次 await run() → COMMIT` 有两个问题：
 * 事务期间别的请求写入会被卷进同一事务；每条 insert 还各清一次全站缓存 + 重置 checkpoint。
 * better-sqlite3 的 transaction(fn) 在同一连接上一次性提交，这里顺带把失效收敛成一次。
 */
export async function transaction<T>(fn: (db: Database) => T): Promise<T> {
  const store = await getStore();
  const started = performance.now();
  const result = store.compat.raw.transaction(() => {
    const value = fn(store.db);
    // better-sqlite3 会在回调返回 Promise 时立即 COMMIT，之后 await 到的写全在事务外，
    // 异常也不会回滚。宁可抛错并回滚，也不留一个「看起来是事务」的假事务。
    if (value instanceof Promise) {
      throw new Error("transaction 回调必须同步执行，禁止 await 或返回 Promise");
    }
    return value;
  })();
  const ms = performance.now() - started;
  if (isSlow(ms)) logSlowQuery(ms, "transaction");
  persist(store);
  if (!writeBatching()) invalidateReadCache();
  return result;
}

/**
 * 全自审：原子写「状态变更 + 审计日志」，二者同生共死，杜绝
 * 「删了但没日志」或「日志说删了但没删」的不一致窗口。
 * 放在 db.ts（sql.js 类型仅在 allowFiles 内出现），调用方无需 import sql.js。
 */
export async function applyAutoReviewAtomic(input: {
  postId: number;
  nextStatus?: "published" | "trash";
  log: {
    postTitle: string;
    postContent: string;
    postSourceUrl: string;
    action: string;
    reasons: string;
    mode: string;
    engine: string;
    signal: string;
    createdAt: string;
  };
}): Promise<number> {
  const store = await getStore();
  // 用 compat 的事务 + runChanges：applied 必须由真实 UPDATE 影响行数决定，
  // 否则并发下人工已处理该帖时 UPDATE 影响 0 行，日志却谎报 applied=1。
  const applied = store.compat.raw.transaction(() => {
    let changed = 0;
    if (input.nextStatus) {
      // status='draft' 安全阀：判定期间被人工处理过的帖子不再改动
      // 自动审核 approve 也写 reviewed_at：judgePost 的 AI 二判比 defaults 的宽泛正则更准，
      // 若不标记，下次冷启动会被旧规则打回 draft（自审成果被启动复检覆盖）。
      // reject（nextStatus='draft'）不写：保持待人工复检的可能。
      const reviewedMark = input.nextStatus === "published" ? [input.log.createdAt] : [];
      changed = store.compat.runChanges(
        `UPDATE posts SET status = ?${reviewedMark.length ? ", reviewed_at = ?" : ""}
          WHERE id = ? AND status = 'draft'`,
        reviewedMark.length
          ? [input.nextStatus, reviewedMark[0], input.postId]
          : [input.nextStatus, input.postId]
      );
    }
    store.compat.run(
      `INSERT INTO auto_review_log
         (post_id, post_title, post_content, post_source_url, action, reasons, mode, engine, signal, applied, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        input.postId,
        input.log.postTitle,
        input.log.postContent,
        input.log.postSourceUrl,
        input.log.action,
        input.log.reasons,
        input.log.mode,
        input.log.engine,
        input.log.signal,
        changed > 0 ? 1 : 0,
        input.log.createdAt,
      ]
    );
    return changed > 0 ? 1 : 0;
  })();
  persist(store);
  if (!writeBatching()) invalidateReadCache();
  return applied;
}
