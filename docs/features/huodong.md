# 活动页（`/huodong`）

## 入口

- 页面：`src/app/(site)/huodong/page.tsx`（`force-dynamic`，服务端组件）
- 数据：`getActivitiesWithState()`（`src/lib/queries.ts`）→ `SELECT * FROM activities WHERE is_active = 1 AND start_at <= ? AND end_at >= ?`，结果 30s 缓存，渲染前再按同一个 `now` 过滤一次
- 后台：`/admin/activities`（`src/app/admin/(protected)/activities/page.tsx`）→ `listActivities()` / `createActivity()` / `toggleActivityActive()` / `toggleActivityOfficial()`，写入口在 `src/app/admin/actions.ts`
- 大促活动自动同步：`src/lib/huodong-sync.ts`（核心库）+ `scripts/huodong-sync.mjs`（CLI 运行器）+ worker 主通道接线（`src/app/api/worker/run/route.ts`，`runHuodongSyncIfDue()`）。京东默认 poolId `1`=营销日历热门会场、`2`=热门榜单、`11`=京享红包（env `HUODONG_SYNC_JD_POOL_IDS` 可覆盖），走 `jd.union.open.activity.query`（营销日历）→ `promotion.common.get` 转链；业务 code=1002003（未查询到数据，京享红包非大促期常态）按空列表成功静默处理。京东超补爆品走 `jd.union.open.goods.jingfen.query`（请求体键 `goodsReq`，eliteId=12254，按佣金比例降序取前 N，N=env `HUODONG_SYNC_JD_CHAOBU_MAX` 默认 10、0 关闭、clamp 0..50），复用 official-rank 的 `buildJdJingfenParams`/`parseJdOfficialRank` 解析与 `promotion.common.get` 转链；行键 `auto-huodong:jd-chao:<itemId>`，24 小时 TTL 随同步滚动；标题带「京东超补爆品｜」前缀；**不展示佣金比例**（对齐 2026-12-31 官方热榜改版口径：价格可见、佣金不外显）。另设 `JD_ACTIVITY_URLS` 人工链接通道（京东联盟后台「奖励活动推广」等区块复制 `标题|URL`，每行/分号分隔），转链后行键 `auto-huodong:jd-man:<sha1(url)前16>`，7 天 TTL。拼多多走 `pdd.ddk.rp.prom.url.generate`（channel_type=-1）；淘宝无列表 API，会场链接由人工配置 `TB_ACTIVITY_URLS`（每条 `标题|URL`）后复用 `convertTbLinks` 万能转链。活动接口不返回佣金比例——「佣金」维度只能来自商品/榜单接口，不在本同步范围内。
- 迁移：`activities.official` 由 `MIGRATIONS` v41（`activities_official`）补齐；**不要**写进 `src/lib/schema.ts` 的 `CREATE TABLE`，否则新库 ADD COLUMN 会 duplicate column

## 命令

```bash
node --experimental-strip-types --test tests/queries.test.ts tests/migrations-clean-clicks.test.ts
npm run activities:prune          # 过期活动清理 dry-run（默认只读）
npm run activities:prune:apply    # 实际物理删除（cron 用这个）
npm run huodong-sync              # 大促活动同步 dry-run（默认只读，加 --apply 才写库）
```

## 不变量（改动前必读）

1. **只展示进行中**：`is_active = 1` 且 `start_at <= now <= end_at`。过期活动即时下线，页面没有「已结束 / 存档」区（`ended` 恒为空数组，兼容旧类型）。缓存最多让刚过期的行多留 30s；页面过滤不复用 SQL 之外的第二套时间口径。
2. **平台分类保持不变**：`Cat` / `PLATFORM_KEYWORDS` / `matchCat` 是既有宽松关键词匹配（京东 / 淘宝 / 拼多多），新增筛选不得改写它们，否则线上「京东」「JD」「jd.com」等写法会漏配。
3. **官方筛选与 cat 组合**：`?official=1` 时 `officialOnly = true`，`liveRows = pick(live).filter(a => !officialOnly || a.official === 1)`；「官方」链接必须保留当前 cat（`/huodong?cat=<cat>&official=1`），取消筛选回到 `/huodong?cat=<cat>`。`official === 1` 的卡片标题行渲染 `<span className="tag tag-blue">官方</span>`。
4. **正文与链接走统一安全出口**：`content` 只存纯文本，渲染必须走 `renderContent`（转义 + 白名单链接），不得 `dangerouslySetInnerHTML` 原始 HTML；`url` 过 `safeExternalHref`，`color` 过 `safeColor`。
5. **过期清理口径**：`deploy/activities-prune-cron.sh` 每日 03:20（`CRON_TZ=Asia/Shanghai`）调用 `scripts/auto-prune-activities.mjs --apply`；范围是 `end_at` 非空且早于 cutoff 的**所有**活动行（含已下架/仅作历史），`ACTIVITIES_PRUNE_RETENTION_DAYS=0` 表示到期即删（cutoff=now），脚本缺省 90 天，按需在 `.env.local` 显式配 0。紧急停在 `.env.local` 设 `ACTIVITIES_PRUNE_ENABLED=0`，cron 每次读文件、无需 rebuild。
   - **快照磁盘保护（#71，2027-01-02，opt-in、默认行为不变）**：`.env.local` 可设 `ACTIVITIES_PRUNE_BACKUP_COMPRESS=1`（流式 gzip 成 `.bak-activities-auto-<ts>.gz`，0600，不残留 `.db`/`.gz.tmp`）与 `ACTIVITIES_PRUNE_BACKUP_KEEP=N`（正整数，只保留最近 N 份快照，覆盖默认 7 天 TTL；`.db`/`.gz` 混合排序、`.gz.tmp` 不计入）。未设置时仍产出未压缩 `.db` 并按 7 天 TTL 清理；即使当天无到期活动也执行快照清理。生产 `.env.local` 开启两项以防每日 2.4G 未压缩快照再次跌破 CD `MIN_FREE_GB=12`。
6. **自动同步只认自己的行**：`huodong-sync` 只写/更新 `key` 以 `auto-huodong:` 为前缀的活动行（JD=`auto-huodong:jd:<活动id>`、PDD=`auto-huodong:pdd:chan<type>`、TB=`auto-huodong:tb:<sha1(url)前16位>`），upsert 的 `ON CONFLICT` 只更新 title/url/content/start_at/end_at，**绝不更新 `is_active`/`official`/`color`**——后台手动下架的自动行不会被同步复活，手工添加的行（不同 key）永不被触碰；JD 新增两类行键前缀 `auto-huodong:jd-chao:` 与 `auto-huodong:jd-man:` 同样只 upsert title/url/content/start_at/end_at，绝不更新 `is_active`/`official`/`color`；自动行 `official` 恒为 1、`platform` 固定写「京东/拼多多/淘宝」（/huodong 的 `PLATFORM_KEYWORDS` 依赖这些中文命中）。同步由 `HUODONG_SYNC_ENABLED=1` 门控（默认关），节流挂 `globalThis`（`HUODONG_SYNC_INTERVAL_MIN`，默认 360 分钟）；三平台彼此隔离，单平台失败不影响其余平台与采集主通道；dry-run（缺省）零写库、不触碰数据库。

## 已知坑

- `activities:prune` 是**物理删除**且不可回滚：脚本删除前会先做 WAL 在线备份并导出待删行到 `artifacts/`；手工执行默认 dry-run，不要习惯性加 `--apply`。
- 后台列表 `listActivities()` 含下架/过期行且不走 30s 缓存，但前台 `getActivitiesWithState()` 有缓存；后台改完靠 `revalidatePath("/huodong")` 立即生效，缺任一处 revalidate 会出现「后台改了前台不变」。
- 活动 `key` 是唯一键：重复提交会走 `?error=duplicate`，不是覆盖更新；要改已有活动目前只能改库（后台没有编辑页）。
- `huodong-sync` 的库访问是依赖注入：`src/lib/db.ts` 里有扩展名省略 import，node ESM 直跑解析不了，所以核心库只在 `apply=true` 且缺省 `deps.db` 时才懒加载 db.ts（Next 打包器路径）；`scripts/huodong-sync.mjs --apply` 必须自建 better-sqlite3 句柄注入（`one` 要用 `statement.reader` 分流读写，写语句走 `.get` 会抛 "This statement does not return data"）。
- 奖励活动 API（`jd.union.open.activity.bonus.query`）当前账号 403 无访问权限【需申请】，自动化走 `JD_ACTIVITY_URLS` 人工链接通道（申请进度见 `docs/人工待办.md`）。
- 京享红包仅大促期有数据，非大促期 poolId=11 静默空转（业务 code=1002003 按空列表成功处理，不算同步失败）。
- 超补爆品响应无活动起止时间，统一以同步时刻起 24h 为展示窗口，SKU 掉出补贴池后自然过期。
- JD/PDD 活动接口的响应字段按宽松取值兜底（多别名深搜），上线后首轮建议先 dry-run 核对 skipped reason；PDD `pdd.ddk.rp.prom.url.generate` 真实响应形态未实测。淘宝无官方活动列表 API，会场 ID/链接必须人工从淘宝联盟后台「我要推广-活动推广」复制进 `TB_ACTIVITY_URLS`（每场大促几个会场，一次配置）。
