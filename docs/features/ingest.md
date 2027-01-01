# 采集入库（ingest）

## 入口

- 批量入库：`src/lib/ingest.ts:120` `ingestItems`（内部 `ingestItemsInner` `:124`，包 `withWriteBatch`），供内部采集与 `/api/import` 共用
- 单源：`runSource`（`:427`，带锁）/ `runSourceUnlocked`（`:448`）；全量：`runActiveSources`（`:524`，可选 `urlIncludes` / `excludeUrlIncludes` / `dueOnly`）
- 到期调度：`src/lib/schedule-policy.ts` 纯模块（零 DB 依赖，只 `import ./format.ts`）：`intervalMinutesOf(s)`（`type === "openapi"` 或 URL 含 `/openapi/` 下限 1 分钟，其余下限 5 分钟）、`selectDueSources(sources, nowMs, opts)`（active + URL 过滤；`respectInterval !== false` 时 `last_run_at` 空/非法视为到期、URL 含 `/openapi/` 始终到期、其余按 `interval_min` 到期；按超期倍率降序、同倍率 id 升序）、`computeFailingSources(sources, runs, threshold = 3)`
- 触发：`POST /api/worker/run`（`src/app/api/worker/run/route.ts:14`），鉴权 `isWorkerAuthorized`（`src/lib/worker-auth.ts:34`，只认 `x-worker-token` / `Bearer`，恒定时间比较 `:26-31`），另有 30 次/分钟 IP 限流（`route.ts:20`）；主通道调用 `runActiveSources({ excludeUrlIncludes: "/openapi/", dueOnly: true })`，`{"onlyOpenapi": true}` 分支与其余手动分支保持原顺序语义（不传 `dueOnly`）
- 健康告警：`GET /api/health` 鉴权分支（`src/app/api/health/route.ts`）新增 `failingSources`（由 `getRecentRunsBySource(5)` + `computeFailingSources(sources, runsBySource, 3)`：连续 ≥3 次非空 `source_runs.error` 的活跃源，`lastError` 截断 200 字）；`stalledSources` 预算改 `intervalMinutesOf(s) * 60_000 * 2`；未鉴权响应仍只有 `{ ok, status, uptimeSec }`
- 默认源：`src/lib/defaults.ts` 的 `REAL_SOURCES`；cjx8 官方接口在 `:526-537`（`interval: 1` 分钟，`https://cjx8.com/openapi/post`）
- 自动存量去重：`src/lib/auto-dedupe.ts` 的 `runAutoDedupe`（单轮）/ `runAutoDedupeIfDue`（节流入口）；worker 主通道在 `huodongSync` 之后调用 `runAutoDedupeIfDue()`，手动入口 `POST /api/worker/run` 传 `{"autoDedupe": true}` 或 `{"autoDedupe": {"dryRun": true, "limit": 50}}`。开关 `AUTO_DEDUPE_ENABLED=1`（默认关闭），间隔 `AUTO_DEDUPE_INTERVAL_MIN`（默认 360 分钟，最小 5），节流标记 `channels_meta.auto_dedupe:last_run`，并发锁 `auto-dedupe`
- 定时：`deploy/setup-server.sh:136-152` 生成 `/etc/cron.d/xianbaoju`（主通道 `*/5`、cjx8 快通道 `* * * * *`、健康检查每分钟、完整性基线每 10 分钟）

## 命令

```bash
npm run worker:run                                    # 单次跑源（脚本直连）
curl -X POST -H "x-worker-token: $WORKER_TOKEN" -H 'content-type: application/json' \
  -d '{}' http://127.0.0.1:3000/api/worker/run        # 生产触发
npm run db:stats                                      # 帖数/源数/最近采集
node --experimental-strip-types --test tests/auto-dedupe.test.ts  # 自动存量去重单测（离线临时库）
node --experimental-strip-types scripts/dedupe-cjx8.mjs           # 存量清理只读 dry-run（--apply 才写库）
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
10. **cjx8 优先去重（2026-12-30）**：重复内容只保留 cjx8.com 官方接口来源。`src/lib/dedupe-cjx8.ts` 是单一判据（锚定 `isCjx8PostUrl` + 30 字短标题 + `findDuplicate` 0.82 / 价格差 <=15% / 数字集合交叉），来源判据不用 `source_name`（会随作者变化）。入库时 cjx8 命中非 cjx8 旧帖，走 `deletePost()` 物理删旧帖并同事务写 `deleted_fingerprints`（止住删-采-删），再插 cjx8；非 cjx8 命中 cjx8 则跳过；置顶/广告/非 published/后台手建帖豁免。存量清理用 `node --experimental-strip-types scripts/dedupe-cjx8.mjs`（默认 dry-run，`--apply` 在线备份后执行），与入库共用同一判据。**自动轮询去重**（`src/lib/auto-dedupe.ts`）：`AUTO_DEDUPE_ENABLED` 去空白后严格为 `"1"` 才运行（默认关闭、零副作用），按 `AUTO_DEDUPE_INTERVAL_MIN`（默认 360 分钟，最小 5）以 `channels_meta.auto_dedupe:last_run` 单调节流，`tryLock("auto-dedupe")` 抢锁失败返回 `throttled: true` 且不写标记；运行时分两遍按 `id` 游标分页扫描 `published` 帖（每页 2000 条），索引构建与匹配调用 `dedupe-cjx8.ts` 的 `addCjx8DedupePosts` / `matchCjx8DedupeIndex`，删除同样只走 `deletePost(..., { reason: "cjx8-dedupe" })` 且逐条删前复核（TOCTOU）；默认单轮最多删 200 条（显式 `limit` 为正数时夹在 1–500，非法或 ≤0 回退默认 200）；`dryRun` 零写入（不删帖、不写标记）。`scripts/dedupe-cjx8.mjs` 复用同一索引与匹配函数，CLI/报告/备份/日志/BUSY 重试语义不变。

11. **采集鲁棒性口径（2026-12-31）**：
    - **字符集探测**（`src/lib/read-text.ts`）：`readTextLimited` 先流式收集字节（累计 >2MB 立即中止并抛「响应体超过 2MB，已中止」），再走 `detectCharset(contentType, bytes)` / `decodeTextBytes(bytes, contentType)`：`content-type charset=` → BOM（UTF-8/UTF-16LE/UTF-16BE）→ 前 4KB 的 `<meta charset>` / `<meta http-equiv content=...charset=>` / `<?xml encoding=>` → 默认 `utf-8`；`gb2312`/`gbk`/`gb18030` 归一 `gb18030`，非法 charset 回退 `utf-8` 不抛错。
    - **抓取重试**（`src/lib/fetchers.ts` `fetchText(url, fetchImpl?, extraHeaders?, opts?)`）：第 4 参 `{ retries = 2, retryDelayMs = 300, sleep = (ms) => Promise<void> }`；只对网络/超时类错误（`TypeError` / `DOMException` `AbortError` / `TimeoutError`）与 HTTP `429/500/502/503/504` 重试，退避 `retryDelayMs * 第几次失败`（1 起），有 `Retry-After` 秒数则优先并封顶 2000ms；`400/401/403/404` 等其它 4xx、重定向异常、SSRF/DNS 拦截、2MB 超限**不重试**；每次重试完整重走 `fetchOnce`（逐跳 SSRF 复查 + 同源 Cookie 规则不变）。
    - **RSS/Atom 解析**（`src/lib/feed-parse.ts` `parseFeedItems(xml)`，`rssItems` 只做映射）：Atom 支持对象 link `@_href` 且 `rel=alternate` 优先；`pubDate` / Atom `published|updated` / `dc:date` / ISO 统一为站点时区（+08）`YYYY-MM-DD HH:mm:ss`，无时区 ISO 按 +08 解释，未来 >1 天或非法为 `undefined`；`guid` 仅 http(s) 才回退 URL，`urn:uuid:` 不落 URL；正文在 `content:encoded`（或 Atom `content`）与 `description/summary` 间按去标签文本长度取更长者。
    - **微博时间**（`src/lib/weibo.ts`）：`toPost` 补 `createdAtMs`（epoch 毫秒，用于排序/比较），`createdAt` 由 `formatWeiboTime(ms)` 生成固定 +08 串 `YYYY-MM-DD HH:mm:ss`（不再用 `toLocaleString`）；`weiboStamp(raw)` 兼容横杠/斜杠/T 分隔，`fetchers.ts` 引用同一实现。
    - **入库价格回退**：`item.price ?? extractPrice(title) ?? extractPriceFromContent(stripTags(description).slice(0, 300))`；`extractPriceFromContent`（`src/lib/ai.ts`）只认强到手语境（到手/实付/券后/折后/特价/仅需/低至 + 可选冒号/`¥`/`￥` + 数字）或裸 `¥/￥` 数字且紧前不是 原价/原售价/日常价/市场价/划线价/专柜价/吊牌价/参考价/门市价；不认裸 `N元`，不得把「满200减20元券」「原价99元」抽成价格。
    - **cjx8 替换不重复推送**：`ingest.ts` 的 cjx8 替换分支在删旧帖前用 `replacementHadPushLogs(deleteIds)` 查 `push_logs`，旧帖已推送过则本次 `suppressPush` 跳过 `dispatchPost`（入库/SSE/`added` 照常），旧帖从未推送则照常推送新帖。`dispatchPost` 异常不再空 catch，改为 `console.warn(JSON.stringify({ event: "push_dispatch_failed", postId, reason }))`。
12. **OpenAPI(cjx8) 失败与冷却口径**（`src/lib/fetchers-openapi.ts`）：`CJX8_OPENAPI_TOKEN` 为空时真实源（`source.id > 0` 且非 dryRun）直接抛错（含 `CJX8_OPENAPI_TOKEN`），`source.id = 0` 或 dryRun 零请求返回 `[]`；`401/403` 不写 `openapi_fail:*`、不推进游标，立即抛 `官方接口鉴权失败（HTTP ${status}）`；`429` 读 `Retry-After`（仅秒数，默认 60、夹 1–300）写 `channels_meta.openapi_cooldown_until:<sourceId>`（站点时区 `stamp`），冷却期内零请求返回 `[]` 并 warn `openapi_cooldown`，不写 failKey，保留已抓条目并推进游标到最后一个成功分钟；其它 5xx/400 维持连续 5 次失败跳分钟语义（`dryRun` 不写冷却键）。

## 已知坑

- `WORKER_TOKEN` 只在服务端 `.env.local` 生效；本机跑契约测试前必须把它注入当前会话环境，否则 401。
- cjx8 robots 对 AI UA 全禁，只有官方 `openapi/post` 是被允许的入口；新增源不要碰详情页 HTML。
- OpenAPI 401/403 不再写 `openapi_fail:*` 也不再推进游标（避免把鉴权故障当瞬时失败跳过分钟），但连续 5 次其它失败跳过的分钟仍不会自动回补；429 冷却期间该源 `source_runs` 记 ok/fetched=0（冷却态需读 `channels_meta.openapi_cooldown_until:<id>` 或日志 `openapi_cooldown`）。
- `sources.interval_min` 只在主通道 `dueOnly: true` 时生效（openapi 源始终到期）；`DISABLE_SCHEDULER=1` 时 `src/lib/scheduler.ts` 的 `dueSources` 关闭，与此处无关。主通道与 `onlyOpenapi` 手动分支共用 `runActiveSources`，改调度必须保持 `dueOnly` 默认 false 的旧语义。
- cron 脚本用 `/var/lock/*.lock` 互斥，容器内手动并发跑会互相阻塞而不是并行；排障先看锁文件。
- `scripts/prune.mjs` 等独立脚本不注册自定义 SQL 函数，将来若要写 `posts` 需自行注册，否则 `fts_rank` 相关语句会报 no such function。
- **自动去重默认关闭**：不配置 `AUTO_DEDUPE_ENABLED=1` 时主通道的 `runAutoDedupeIfDue()` 立即返回 `null`、零写库；手动 `{"autoDedupe": true}` 分支直接调用 `runAutoDedupe`（不检查开关，与 `officialRank` 手动分支同口径），仍受豁免项、dryRun 与删除上限约束。
- **自动去重有固定全量扫描成本**：每轮对全部 `published` 帖做两遍分页扫描（每页 2000 条），受 `AUTO_DEDUPE_INTERVAL_MIN`（默认 360 分钟）节流，且只在 worker 主通道轮末执行；未到间隔或已被锁占用时不做扫描。
- **分桶预筛比入库模糊召回更严**：自动去重与脚本都按 `dedupe-cjx8.ts` 的归一化 30 字短标题分桶，只有同桶才进入 0.82 / 价格差 <=15% / 数字集合判定（宁可漏删不误删）；入库路径另有 FTS 召回。三条路径共用 `dedupe-cjx8.ts` 同一纯判据，不得各写阈值。
- 30 字短标题截断统一由 `dedupe-cjx8.ts` 的 `cjx8DedupeTitle` 提供（按码点截断，与入库一致），自动去重、脚本与其它调用方不得自行 `slice(0, 30)`，否则代理对字符会导致两侧分桶不一致而漏判。
- 自动去重挂在 worker 主通道（每次主通道采集末尾轮询），不需要改服务器 cron；上线只需部署代码并在 `.env.local` 配置 `AUTO_DEDUPE_ENABLED=1`（可选 `AUTO_DEDUPE_INTERVAL_MIN`）后重启/重建容器（`deploy/` 不在 CD 上传包内）。

## 微博商城链接解析转链（2026-12-31）

- **背景**：微博线报作者的拍/凑单品常带微博商城链接 `https://shop.sc.weibo.com/h5/goods/index?iid=<数字>`（无佣金）。2026-12-31 生产探测（artifacts/weibo-shop-20261231/probe1-4.sh）确认无登录解析路径：**蜘蛛 UA 是唯一放行通道**。三跳链路：
  1. 蜘蛛 UA（`Baiduspider/2.0`）no-follow GET 商品页 → 302 Location = 原博主的 `union-click.jd.com/jdc?e=&p=...` 联盟链（普通 UA / 手机 UA / 带 Referer 全被挡到 `passport.weibo.com` SSO）；
  2. 桌面 UA GET jdc → 200 JS 页，`var hrl = 'https://union-click.jd.com/jda?...'`；
  3. 桌面 UA + `Referer=<jdc>` no-follow GET jda（**不需要 h5st**）→ 302 Location = 真实京东落地。
- **落地两类与转链口径**：`item.jd.com/<数字>.html`（SKU，`extractJdMaterialId` type=sku）与 `pro(.m).jd.com/mall/active/<活动id>/`（会场页，type=activity）交给既有京东转链（`promotion.common.get`，与 huodong-sync 同款）生成我方佣金链；`jd-other`（其余 *.jd.com 路径）与解析失败一律不转、不阻断采集。落地 URL 落库前清洗掉 `daogou_uid` / `pcdk` / `utm_*` / `cu` 等上游归因参数（`cleanJdLanding`）。
- **落库口径**：`post_links.raw_url` = **微博商城原链**（stripTrackingParams 归一化），`target_url` = 我方推广链，`provider='jd'`；**union-click / jda 中间链绝不落库**（affiliate.ts 在京东任务里把落地页转链结果的 raw_url 重映射回微博原链，`weiboLandingByLandingKey`）。QQ 日报的平台标签映射 `shop.sc.weibo.com → 京东`（`qq-notify.ts`）因此变得准确。
- **预算与幂等**：解析只在京东 provider 已配置时进行（`jdConfig` 判空零请求），单帖 ≤ `AFFILIATE_MAX_LINKS=8` 条，单跳 3s / 总 10s 预算并计入整轮转链预算；幂等判据 = 同帖已有 `stripTrackingParams(raw_url)` 相同且 `provider <> ''` 的 post_links 行（affiliate-store 原地 UPDATE 口径）。
- **存量回填**：`node --experimental-strip-types --env-file-if-exists=.env.local scripts/weibo-shop-backfill.mjs`（默认 dry-run；`--apply` 单事务写库 + BUSY 退避；`--limit=N`；`--self-test` 用 stub 在 ：memory: 造库自测，不打网络）。摘要 `{mode, posts, matched, resolved, converted, failed, skipped_already, busyRetries}`。

## 批次收尾读缓存预热（prewarmHotReads，2027-01-01）

- **背景**：`withWriteBatch` 结束的 `invalidateReadCache()` 硬全清是「写后立即可见」契约（`queries.test.ts` 批次用例锁定），但每轮 worker 跑完全站缓存归零，批次后的第一个访客要硬扛整页重建（2027-01-01 生产实测首页冷态 TTFB ~1.8s，其中 C 类 COUNT ~800ms + rank 窗口聚合 ~830ms）。
- **机制**：`ingestItems` 在写批次结束后调用 `prewarmHotReads()`（`src/lib/prewarm.ts`），以与首页 `(site)/page.tsx` 完全相同的口径后台重建热门查询（`listPosts({page:1})` / `rankPosts("1h")` / `getChannels` / `getPlatforms` / `getActiveAds`）。利用 `cached()` 的 in-flight 去重，预热期间到达的访客与预热共享同一次计算，预热完成后直接命中热缓存。预热只是加速不是正确性依赖：任何一路失败静默忽略，不影响采集结果。
- **配套**：`src/lib/cache.ts` 的 `cached()` 支持 stale-while-revalidate（TTL 过期且在宽限期内立即回旧值 + 后台单飞刷新，默认宽限 `clamp(ttl*4, 15s, 120s)`，`{staleMs: 0}` 显式关闭）；`rankPosts` 缓存键已去掉分钟级 `since`（旧键每分钟换键 = 每分钟必冷启动一次重算）。契约测试 `tests/cache-swr.test.ts`（SWR 行为 + 源码契约，已登记进 package.json test 清单）。
- **不变量**：批次结束仍硬失效（`db.ts withWriteBatch` 语义不变）；管理类写（撤帖/删评）继续走 `invalidateReadCache()` 硬失效，SWR 只作用于自然过期；预热代码里任何查询口径改动必须与首页保持同一键（否则预热白做）。
