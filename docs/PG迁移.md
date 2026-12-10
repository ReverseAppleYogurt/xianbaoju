# 切换到 PostgreSQL 的操作手册

> 现状：运行时用 SQLite（better-sqlite3 + WAL），单写者、单实例。
> 触发条件：需要多实例、日增 > 1 万条、或要用 pgvector 做语义去重。
> 注意：单实例交付**不需要**执行本迁移；本文是扩容路径。

## 一、准备

1. PostgreSQL 18 实例（云托管或自建），建库 `ciying`，编码 UTF8。
2. 执行 `db/schema.postgres.sql` 建表。
3. 安装依赖：`npm i pg`（移除 sql.js 前先保留一版可回滚镜像）。

## 二、改代码（集中在 3 个文件）

| 文件                              | 改动                                                                                                                             |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `src/lib/db.ts`                   | 用 `pg.Pool` 替换 better-sqlite3 兼容层；`all/one/run/insert` 改为 async 查询；`insert` 用 `RETURNING id`；`flushNow()` 变空实现 |
| `src/lib/queries.ts`              | 占位符 `?` → `$1`；`IFNULL` → `COALESCE`；`date('now','localtime')` → `CURRENT_DATE`；布尔字段 0/1 → true/false                  |
| `src/lib/seed.ts` / `defaults.ts` | `db.exec/db.run` 换成 pg client；`INSERT ... last_insert_rowid()` 改 `RETURNING id`                                              |

保持函数签名不变，页面与组件零改动——这是当初把 SQL 收在 `queries.ts` 的原因。

## 三、时间字段

SQLite 里存的是 `YYYY-MM-DD HH:MM:SS` 字符串，PG 用 `TIMESTAMPTZ`：

- 查询参数用 JS `Date`，比较交给数据库；
- 展示层 `format.ts` 继续把 Date 格式化成 `YYYY-MM-DD HH:MM:SS`；
- 排序/窗口条件用 `published_at >= now() - interval '1 hour'`，不要字符串比较。

## 四、数据搬迁

```bash
# 1) 停写入（停调度：DISABLE_SCHEDULER=1 后重启，或直接停服）
# 2) SQLite → CSV（node 脚本，逐表导出）
node scripts/export-csv.mjs        # 待补：channels/sources/posts/post_images/post_links/link_clicks/comments/activities
# 3) 导入
psql -d ciying -c "\copy channels FROM 'channels.csv' CSV HEADER"
...
# 4) 重置序列
psql -d ciying -c "SELECT setval('posts_id_seq', (SELECT MAX(id) FROM posts));"
```

注意：先迁 `channels`、`sources`，再 `posts`，最后 `post_links` / `link_clicks` / `comments`（外键顺序）。

## 五、并发与任务

- sql.js 时代靠**单进程**保证不丢写；PG 后可以多实例，但要把：
  - 采集互斥锁 `src/lib/lock.ts` → **PG advisory lock**（`pg_try_advisory_lock(42)`）
  - SSE 事件总线 `src/lib/bus.ts` → **Redis Pub/Sub**（多实例共享）
  - 读缓存 `src/lib/cache.ts` → Redis（可选）
- 调度器仍只在一个实例开（`DISABLE_SCHEDULER=1` 其余实例），或改用外部 cron 打 `/api/worker/run`。

### 结构差异只读巡检

对仓库基线 `db/schema.postgres.sql` 与导出的实际 DDL 做纯文本巡检：不联网、不读 `.env*`、
不连数据库、不写文件。

```bash
node scripts/check-pg-schema.mjs \
  --expected db/schema.postgres.sql \
  --actual /path/to/actual-schema.sql \
  --json
```

该命令是 **report-only**：只要两个文件可读就恒 `exit 0`，差异写入报告但不接 CI block、
不阻断构建或部署；用法错误或文件不可读才 `exit 2`。差异 id（如 `table_missing`、
`column_diff`、`index_missing`）必须人工判读：SQLite/PG 方言差异与等价写法（如
`TIMESTAMPTZ` 和 `TIMESTAMP WITH TIME ZONE`）都可能误报，不能直接当作迁移失败结论。

## 六、验收

1. `npm test` + `npm run typecheck` 通过（测试不依赖 DB）。
2. 首页/频道/详情/搜索 SQL 在 PG 上 explain analyze，确认走索引。
3. `npm run loadtest`：对比 SQLite 基线（首页 107 RPS、p95 249ms）。
4. 抓取一轮：`POST /api/worker/run`，检查 `source_runs` 与 `posts` 计数。
5. 回滚方案：保留上一版镜像 + SQLite 数据文件，回退只需切换镜像与 `DB_PATH`。
