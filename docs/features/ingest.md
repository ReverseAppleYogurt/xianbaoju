# 采集入库（ingest）

## 入口

- 批量入库：`src/lib/ingest.ts:120` `ingestItems`（内部 `ingestItemsInner` `:124`，包 `withWriteBatch`），供内部采集与 `/api/import` 共用
- 单源：`runSource`（`:427`，带锁）/ `runSourceUnlocked`（`:448`）；全量：`runActiveSources`（`:524`）
- 触发：`POST /api/worker/run`（`src/app/api/worker/run/route.ts:14`），鉴权 `isWorkerAuthorized`（`src/lib/worker-auth.ts:34`，只认 `x-worker-token` / `Bearer`，恒定时间比较 `:26-31`），另有 30 次/分钟 IP 限流（`route.ts:20`）
- 默认源：`src/lib/defaults.ts` 的 `REAL_SOURCES`；cjx8 官方接口在 `:526-537`（`interval: 1` 分钟，`https://cjx8.com/openapi/post`）
- 定时：`deploy/setup-server.sh:136-152` 生成 `/etc/cron.d/xianbaoju`（主通道 `*/5`、cjx8 快通道 `* * * * *`、健康检查每分钟、完整性基线每 10 分钟）

## 命令

```bash
npm run worker:run                                    # 单次跑源（脚本直连）
curl -X POST -H "x-worker-token: $WORKER_TOKEN" -H 'content-type: application/json' \
  -d '{}' http://127.0.0.1:3000/api/worker/run        # 生产触发
npm run db:stats                                      # 帖数/源数/最近采集
```

## 不变量（改动前必读）

1. **帖子指纹 = `sha1(sourceId + ":" + (url || title))`**（`ingest.ts:62-65`），落 `posts.fingerprint UNIQUE`（`src/lib/schema.ts:32`）。改指纹算法等于让全库重复入库。
2. **图集幂等靠 `UNIQUE(post_id, url)` + `INSERT OR IGNORE`**（`schema.ts:49`、`ingest.ts:264-272`），单帖最多 9 张（`ingest.ts:255-257`），写图失败只降级不阻断入库（`:273-283`）。
3. **`ensureDefaults` 每次启动都会覆盖内置源 config**：`UPDATE sources SET config = ? WHERE name = ?`（`src/lib/defaults.ts:610-614`）。要改内置源选择器，只能改 `defaults.ts` 并走 CI + 部署，直接改 DB 不持久。
4. **cjx8 详情页抓取是熔断状态**：唯一 HTTP 出口 `fetchCjx8Comments`（`src/lib/cjx8-comment-sync.ts:45`）第一行就判 `CJX8_DETAIL_FETCH_DISABLED === "1"`（`:59`）；`docker-compose.yml:52` 默认 `1`。人工回补入口 `POST /api/worker/run {"backfillComments":N}`（`route.ts:63-68` → `src/lib/detail-backfill.ts:188`，上限 50）。恢复抓取的前提是拿到官方评论 API，**不得**改成抓 HTML、**不得**加 cron。
5. **转链行原地更新而不是新插**：同 `(post_id, stripTrackingParams(raw_url))` 命中已有行则 `UPDATE target_url/label/provider`（`ingest.ts:367-385`），`post_links` 表没有唯一索引，幂等靠应用层归一化。
6. **相似标题去重阈值 0.82**（`ingest.ts:198-215`，`findDuplicate(..., 0.82)`，候选池 = 最近 300 条 ∪ FTS 召回）。降低阈值会误杀不同商品的帖。
7. 采集侧一次转链预算 5s（`ingest.ts:360`，`budgetMs: 5_000`）；联盟侧总预算 8s 是 `affiliate.ts` 的默认值，两者不要互相覆盖。
8. **上游评论链接**：`saveUpstreamComments` 写入/补写评论的 `comment_links` 槽位（按 `[链接]` 占位顺序），并对整帖合并跑一次评论转链（预算 3s，未配置平台零请求）；只写 `comment_links`，不写 `post_links`。存量回补用 `scripts/comment-links-backfill.mjs`（默认 dry-run；cjx8 需 `--allow-cjx8-fetch` 显式放开熔断）；`CJX8_DETAIL_FETCH_DISABLED=1` 与实时采集不再回访 cjx8 详情页的熔断口径不变。
9. **展示层重复识别与入库去重分工**：入库 `findDuplicate(..., 0.82)`（不变量 6）决定能否落库；展示层 `detectDisplayDuplicates`（`src/lib/dedupe-display.ts`）只对同批已展示条目两两比对，默认阈值 **0.90**（更保守，宁可漏标也不误标），沿用价格差 >15% 闸门，仅产出「疑似重复」角标或 `hideDuplicates=1` 时水合后隐藏（置顶帖保留），**不改入库 0.82 阈值、不删改已入库帖子**。详情页「相似线报」`findSimilarPosts` 同样按 0.82 精排，只作推荐不判重。
10. **cjx8 优先去重（2026-12-30）**：重复内容只保留 cjx8.com 官方接口来源。`src/lib/dedupe-cjx8.ts` 是单一判据（锚定 `isCjx8PostUrl` + 30 字短标题 + `findDuplicate` 0.82 / 价格差 <=15% / 数字集合交叉），来源判据不用 `source_name`（会随作者变化）。入库时 cjx8 命中非 cjx8 旧帖，走 `deletePost()` 物理删旧帖并同事务写 `deleted_fingerprints`（止住删-采-删），再插 cjx8；非 cjx8 命中 cjx8 则跳过；置顶/广告/非 published/后台手建帖豁免。存量清理用 `node --experimental-strip-types scripts/dedupe-cjx8.mjs`（默认 dry-run，`--apply` 在线备份后执行），与入库共用同一判据。

## 已知坑

- `WORKER_TOKEN` 只在服务端 `.env.local` 生效；本机跑契约测试前必须把它注入当前会话环境，否则 401。
- cjx8 robots 对 AI UA 全禁，只有官方 `openapi/post` 是被允许的入口；新增源不要碰详情页 HTML。
- 失败只写 `channels_meta` 的 `openapi_fail:*`、不写 `source_runs.error` 是已知可观测性缺陷；连续失败 5 次会推进游标跳过该分钟，403 期间数据不会自动回补。
- cron 脚本用 `/var/lock/*.lock` 互斥，容器内手动并发跑会互相阻塞而不是并行；排障先看锁文件。
- `scripts/prune.mjs` 等独立脚本不注册自定义 SQL 函数，将来若要写 `posts` 需自行注册，否则 `fts_rank` 相关语句会报 no such function。
