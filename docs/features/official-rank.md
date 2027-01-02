# 官方热榜（official-rank）

淘宝 / 京东 / 拼多多 三个联盟官方接口的榜单商品 → 按佣金比例取 TOP3 → 自动发布到站点「官方热榜」频道。

## 入口

- 采集与解析：`src/lib/official-rank.ts`
  - 京东：`jd.union.open.goods.jingfen.query`（`eliteId=129` 高佣金榜单，`sortName=commissionShare`），
    逐条 `jd.union.open.promotion.common.get`（`sceneId` 透传 `config.sceneId`，受 `JD_UNION_SCENE_ID` 影响、默认 1；
    materialUrl 为 `jingfen.jd.com/detail/<加密ID>.html`）产出我方 `union-click.jd.com` 推广链。
  - 淘宝：`taobao.tbk.dg.material.optional.upgrade`（关键词物料搜索，读取 `publish_info.income_rate` / `income_info.commission_amount` /
    `coupon_share_url`|`click_url`）；网关 `sort` 实测不生效，本地按佣金比例排序。
  - 拼多多：`pdd.ddk.goods.recommend.get`（`channel_type=2` 实时热销榜，`pid` + `custom_parameters`），
    取 `goods_sign` 逐个 `pdd.ddk.goods.promotion.url.generate` 生成 `mobile.yangkeduo.com` 推广链。
- 入库与节流：`src/lib/official-rank-publish.ts`（`runOfficialRank` / `runOfficialRankIfDue`）
- 频道种子：`src/lib/defaults.ts` 的 `EXTRA_CHANNELS`（slug `official-rank`，名称「官方热榜」，prefix「榜」）
- 触发入口：`/api/worker/run`
  - 主通道每轮末尾自动调用 `runOfficialRankIfDue()`（按 `OFFICIAL_RANK_INTERVAL_MIN` 节流，默认 60 分钟，最小 5）；
    全部平台都未配置（disabled）或 dryRun/持锁 throttled 时不写 `channels_meta['official_rank:last_run']`，补好配置后下一轮即跑。
  - 手动/验证：POST body `{ "officialRank": true }` 立即跑一轮；`{ "officialRank": { "dryRun": true, "platforms": ["jd"] } }` 只预览不写库；
    `platforms` 大小写不敏感，合法子集只跑指定平台，显式传入但全是非法平台名时回退全平台（不静默空跑）。
- 配置复用既有联盟环境变量：`JD_UNION_*`、`TB_UNION_*`（`TB_UNION_ENABLED=1` + APP_KEY/SECRET/ADZONE_ID）、
  `PDD_UNION_*`（`PDD_UNION_ENABLED=1` + CLIENT_ID/SECRET/PID）；`OFFICIAL_RANK_TB_KEYWORDS`（逗号分隔，默认 `纸巾,洗衣液,零食,牛奶`）。
- 站内展示位（2026-12-31 用户指令）：原「相关好物 · 广告」淘宝物料位（`src/components/tb-material-picks.tsx`，首页 / 频道页 / 搜索页 / 详情页四处挂载）已换成「三平台热销 · TOP3」——
  `queries.getOfficialRankTopPicks()` 读本频道（`slug='official-rank'` + `source_name=线报局 · 官方热榜`）里京东 / 淘宝 / 拼多多各自 TOP1..TOP3 的最新已发布帖
  （标题 `TOP<n>｜` 解析名次，过期/失效/非发布/错源/错频道过滤，30s 读缓存），最多 3×3=9 条，固定平台顺序 + 名次升序，链接站内 `/p/<id>`；`hideAds` 或无可用帖返回 null。
  组件名与 props（`keyword/category/limit/rotationKey/hideAds`）沿用不变以兼容四页挂载契约（`tests/seo-geo.test.ts`）。
  **缩略图不显示**（2026-12-31 用户指令）：实测上游原图 18 KB–1 MB/张（京东 PNG 最大 1 MB，9 张约 2.3 MB），
  `/api/img` 代理不缩放、服务端零缓存、浏览器仅 10 分钟强缓存，纯展示位不值得这份流量与回源开销，只渲染文字行；
  回归护栏见 `tests/official-rank-publish.test.ts` 组件契约（`<img>` / `imgProxyUrl` 出现即红）。

## 命令

```bash
node --experimental-strip-types --test tests/official-rank.test.ts
node --experimental-strip-types --test tests/official-rank-publish.test.ts
npm run typecheck && npm run lint && npm run format:check
node scripts/check-constraints.mjs
```

生产手动验证（在服务器，token 取自 `.env.local` 的 `WORKER_TOKEN`，放 header 文件避免出现在 ps）：

```bash
echo '{"officialRank":{"dryRun":true}}' | curl -fsS -X POST -H @"$HDR" -H 'content-type: application/json' \
  -d @- http://127.0.0.1/api/worker/run
```

## QQ 日报（07:00 三平台 TOP1）

每天北京时间 07:00 向 QQ 群推送官方热榜三个平台各自 rank=1 的帖子各一条。

- 入口：`deploy/official-top-digest/send-official-top-digest.mjs`（容器内 `docker exec -w /app` 执行，
  由独立 cron `/etc/cron.d/xianbaoju-official-top-digest` 每天 07:00 `CRON_TZ=Asia/Shanghai` 调
  `deploy/official-top-digest-cron.sh`，日志 `/var/log/xianbaoju-official-top-digest.log`）。
- 幂等键：`official_top_digest:sent:<source>:<YYYY-MM-DD>`（`officialTopDigestSentKey`，source∈{cron,manual}），
  与北京时间日界同口径；发送前 `channels_meta` 原子占位（pending 5 分钟租约接管），失败释放、成功 finalize。
- 选品口径：`official-rank` 频道内 `source_name=线报局 · 官方热榜`、`status='published'` 且未过期的帖子，
  按标题前缀 `${listName}TOP1｜`（京东热销榜/淘宝热销精选/拼多多热销榜）各取最新一条；
  `posts.platform` 存中文名，选品不用该列。只发已成功转链的 `post_links`（`/go/{linkId}` 优先，无链回落 `/p/{postId}`）。
  三平台独立：2/3 个有结果照发，0 个跳过（exit 0）。
- 通道：Qmsg 3.0 优先（`buildOfficialTopQmsgMessage` 纯标题、禁 URL），失败或无文案回退 OneBot
  （`buildOfficialTopDigestMessage` 标题+价格+链接行）；凭证由容器 env_file 注入，不进 crontab/ps。
  退出码约定：未配置=2、发送失败=1、无候选=0。
- 验证（服务器上 dry-run，不发消息、不写幂等标记）：

```bash
DRY_RUN=1 bash deploy/official-top-digest-cron.sh        # 宿主侧（跟 bluegreen.active 容器）
# 或容器内：
docker exec -w /app -e DB_PATH=/app/data/zhxb.db -e SITE_URL=https://xianbaoju.com \
  ciying-web node --experimental-strip-types official-top-digest/send-official-top-digest.mjs --dry-run
```

- 手动真发验收必须带 `DIGEST_SOURCE=manual`（或 `--source=manual`），否则会占用 07:00 cron 的当日幂等名额；
  需要重发同名额时用 `--force`。`/etc/cron.d/xianbaoju-official-top-digest` 由 `deploy/setup-server.sh` 单一来源维护，
  手工改过会被下次重跑 `setup-server.sh` 覆盖，要改脚本本体或 `setup-server.sh` 的 cron 块。
- **部署口径**：CD 归档包排除顶层 `deploy/`，改动 `deploy/official-top-digest-cron.sh` 与 `deploy/setup-server.sh`
  不随 CD 上线；须先由 CD 构建包含 `deploy/official-top-digest/` 的新镜像，再把宿主侧两个脚本与 `cron.d` 带外同步
  （备份 + `bash -n` + 安装 `cron.d` 并 `chmod 600` 日志），最后 `DRY_RUN=1` 验收。
- **trusted Dockerfile 漂移（2027-01-01/02 事故）**：生产 CD 的 compose 读 root-owned `/etc/xianbaoju/docker-compose.yml`，
  其中 `dockerfile: /etc/xianbaoju/Dockerfile`；该 trusted 副本停留在 2026-12-23 旧版，缺仓库 2027-01-01 新增的
  `COPY --from=builder /app/deploy/official-top-digest/ ./official-top-digest/`，只推 master 不会更新它，导致 07:00 日报连续两天
  `Cannot find module '/app/official-top-digest/send-official-top-digest.mjs'`（镜像构建/部署全绿，只有 cron 真跑才暴露）。
  改 Dockerfile 必须备份并同步 `/etc/xianbaoju/Dockerfile` 与 `/srv/xianbaoju/Dockerfile`（两份逐字节一致）。
  门禁：`scripts/check-build-context.mjs` 静态校验每个 `deploy/*-cron.sh` 容器内 `node` 目标在 `deploy/` 下存在且 Dockerfile runner
  有对应 `COPY --from=builder /app/deploy/<dir>/ ./<dir>/`（同脚本 `docker cp ...:/app/<目标>` 的运行时拷贝目标除外）；
  `deploy/verify-deployment.sh` 部署后校验 trusted Dockerfile 与 app Dockerfile 一致、active 容器内 `/app/<目标>` 存在（解析为空即 FAIL）。

## 不变量（改动前必读）

1. **只取能产出我方推广链的商品**：京东必须拿到 `union-click.jd.com` / `u.jd.com` / `3.cn` 的 clickURL，淘宝必须 `coupon_share_url|click_url`
   落在 `*.taobao.com` / `*.tb.cn`，拼多多必须是 `*.yangkeduo.com` / `*.pinduoduo.com` 的 https 链（全局白名单内但非本平台域名同样丢弃）；
   转链失败的候选自动顺延，TOP3 的 `rank` 连续（`tests/official-rank.test.ts` 京东/拼多多采集用例、三平台跨域链接拒绝用例）。
2. **排序口径 = 佣金比例降序**（同比例按佣金金额、价格降序），负值/非法值过滤；拼多多 `promotion_rate` 是千分比（`90` = `9%`），
   淘宝 `income_rate` 是百分比，京东 `commissionShare` 是百分比（`selectOfficialRank` 用例锁定）。
3. **只发不重复的帖（三道判据，2026-12-31 用户指令强化）**：指纹 = `official-rank|<platform>|<东八区 YYYYMMDD>|<商品稳定键 sha1 前16>`，
   商品稳定键 `officialRankStableKey`：拼多多用联盟 `goodsId`（稳定），京东/淘宝用 `normalize(标题) 前 80 码点 + |价格`
   ——联盟返回的京东 `itemId` 与 jingfen `materialUrl`、淘宝 uland 转链参数每批都变，不能作键（曾致同商品每小时连发，见 BUG经验录 166）；
   三道判据：同指纹 → 同 `source_url` 非过期帖 → 24h 窗口（`OFFICIAL_RANK_DEDUPE_HOURS`）内同平台同频道相似标题
   （`findDuplicate` 0.82 + 价格差 ≤15%）即跳过（`duplicate`）。存量清理：`node --experimental-strip-types scripts/official-rank-dedupe-cleanup.mjs`
   （dry-run 默认，`--apply` 事务包裹 + BUSY 退避 + FTS 触发器自测）。
4. **正文不含佣金与含推广链接声明，推广链双通道可见**：正文不展示佣金比例/预计佣金，也不含「含推广链接」声明
   （`OFFICIAL_RANK_DISCLOSURE` 常量已于 2026-12-31 移除）；推广链以正文末尾 `直达链接：${promoUrl}` 行可见，
   同时仍写 `post_links.target_url` + `provider` 走 CTA；正文除「直达链接：」行外不放 URL，避免被详情页 `pickShopLink` 重复渲染。
5. **24h 自动过期**：`expires_at = now + 24h` 且 `expiry_confidence = 2`，过期后列表/详情按既有口径自动隐藏，不物理删库。
6. **不发推送**：榜单采集不调用 `dispatchPost`，避免每轮 TOP3 变化刷屏。
7. **标题 ≤120 码点且前缀不可截断**：`${listName}TOP${rank}｜` 保留（示例「京东热销榜TOP1｜…」），商品名按码点截断补 `…`（`buildOfficialRankTitle` 用例）。
8. **采集调度不新增定时任务（复用 `/api/worker/run` 节流）/不改 `scripts.test` 信任根**；QQ 日报推送 cron 属推送侧，
   2027-01-01 经用户指令新增（`/etc/cron.d/xianbaoju-official-top-digest`，每天 07:00）；
   `tests/official-rank.test.ts` 经 `tests/migrations-expiry.test.ts` side-effect import 挂入 `npm test`，
   `tests/official-rank-publish.test.ts`（独立临时库）追加到 `package.json` 的 `pretest` 列表。
9. **站内展示位只读官方热榜最新 TOP1..TOP3**：`getOfficialRankTopPicks` 按 `platform` 与标题 `TOP<n>｜` 名次分组，同平台同名次取 `published_at/id` 倒序首条（去重窗口内被跳过的名次由上一批兜底）；不展示佣金比例、不展示缩略图（2026-12-31 用户指令，原图 18 KB–1 MB/张不值得展示位流量）、不写库、不触发采集；组件名 `TbMaterialPicks` 与四页 props 不变，`hideAds=1` 或无可用帖时零输出。

## 已知坑

- 京东 `materialUrl` 是**无协议**的 `jingfen.jd.com/detail/<加密ID>.html`，必须补 `https://`（`normalizeHttps`）；
  `jd.union.open.goods.query` 当前账号 403 无权限，`eliteId=22/129/31/40` 可用、`6/7` 返回 401 资源位失效。
- 京东 `promotion.common.get` 成功判据看 `getResult` 内的业务码（`code=200`），顶层 `code=0` 不代表成功。
- 京东转链只传 `pid` 实测业务码 `2001215`「pid的第一段与您的unionId不能相同」，必须传 `subUnionId`
  （`buildPromotionParams` 中 pid 与 subUnionId 互斥）；官方热榜固定用 `JD_OFFICIAL_SUB_UNION_ID = "official_rank"`，
  与 ingest 的 `post_<id>` 归因位同路。
- 淘宝 `material.optional.upgrade` 的 `sort` 参数实测不生效（`total_sales/tk_total_sales/coupon_amount/tk_total_commi` 顺序不变），不要依赖网关排序。
- 拼多多 `pdd.ddk.goods.promotion.url.generate` 必须带已备案的 `p_id` + `custom_parameters`（`{"uid":"xianbaoju"}`），`goods_id_list` 已下线要用 `goods_sign`；
  `page_size` 取值 10–100，传 3 会报 50001/3000000。
- 拼多多 `channel_type=3` 需商品 id，不可用；实时热销榜用 `channel_type=2`。
- 采集预算：每平台最多转链候选 `MAX_CANDIDATES_TO_LINK=4` 条、单次请求超时取 `max(config.timeoutMs, 4000)`、
  淘宝多关键词间隔 `TB_KEYWORD_DELAY_MS=600`，避免叠加在主通道 `maxDuration=300` 尾部超时；淘宝多关键词结果按 `promoUrl` 与商品 `key` 双重去重。
- 响应缺业务码（`code=null`）按错误处理，不当作空榜成功。
- 淘宝图片 `img.alicdn.com`、京东 `img14.360buyimg.com`、拼多多 `img.pddpic.com` 均已在图床白名单；拼多多推荐位偶发 `t00img.yangkeduo.com`，
  详情页原生 img 可显示但 `canOptimize` 为 false。
- 生产验证：`runOfficialRankIfDue` 写入 `channels_meta['official_rank:last_run']`（站点时间字符串），失败尝试也记账，避免每 5 分钟重打网关；
  全平台 disabled 不写该键。
