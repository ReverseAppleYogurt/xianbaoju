# 活动页（`/huodong`）

## 入口

- 页面：`src/app/(site)/huodong/page.tsx`（`force-dynamic`，服务端组件）
- 数据：`getActivitiesWithState()`（`src/lib/queries.ts`）→ `SELECT * FROM activities WHERE is_active = 1 AND start_at <= ? AND end_at >= ?`，结果 30s 缓存，渲染前再按同一个 `now` 过滤一次
- 后台：`/admin/activities`（`src/app/admin/(protected)/activities/page.tsx`）→ `listActivities()` / `createActivity()` / `toggleActivityActive()` / `toggleActivityOfficial()`，写入口在 `src/app/admin/actions.ts`
- 迁移：`activities.official` 由 `MIGRATIONS` v41（`activities_official`）补齐；**不要**写进 `src/lib/schema.ts` 的 `CREATE TABLE`，否则新库 ADD COLUMN 会 duplicate column

## 命令

```bash
node --experimental-strip-types --test tests/queries.test.ts tests/migrations-clean-clicks.test.ts
npm run activities:prune          # 过期活动清理 dry-run（默认只读）
npm run activities:prune:apply    # 实际物理删除（cron 用这个）
```

## 不变量（改动前必读）

1. **只展示进行中**：`is_active = 1` 且 `start_at <= now <= end_at`。过期活动即时下线，页面没有「已结束 / 存档」区（`ended` 恒为空数组，兼容旧类型）。缓存最多让刚过期的行多留 30s；页面过滤不复用 SQL 之外的第二套时间口径。
2. **平台分类保持不变**：`Cat` / `PLATFORM_KEYWORDS` / `matchCat` 是既有宽松关键词匹配（京东 / 淘宝 / 拼多多），新增筛选不得改写它们，否则线上「京东」「JD」「jd.com」等写法会漏配。
3. **官方筛选与 cat 组合**：`?official=1` 时 `officialOnly = true`，`liveRows = pick(live).filter(a => !officialOnly || a.official === 1)`；「官方」链接必须保留当前 cat（`/huodong?cat=<cat>&official=1`），取消筛选回到 `/huodong?cat=<cat>`。`official === 1` 的卡片标题行渲染 `<span className="tag tag-blue">官方</span>`。
4. **正文与链接走统一安全出口**：`content` 只存纯文本，渲染必须走 `renderContent`（转义 + 白名单链接），不得 `dangerouslySetInnerHTML` 原始 HTML；`url` 过 `safeExternalHref`，`color` 过 `safeColor`。
5. **过期清理口径**：`deploy/activities-prune-cron.sh` 每日 03:20（`CRON_TZ=Asia/Shanghai`）调用 `scripts/auto-prune-activities.mjs --apply`；范围是 `end_at` 非空且早于 cutoff 的**所有**活动行（含已下架/仅作历史），`ACTIVITIES_PRUNE_RETENTION_DAYS=0` 表示到期即删（cutoff=now），脚本缺省 90 天，按需在 `.env.local` 显式配 0。紧急停在 `.env.local` 设 `ACTIVITIES_PRUNE_ENABLED=0`，cron 每次读文件、无需 rebuild。

## 已知坑

- `activities:prune` 是**物理删除**且不可回滚：脚本删除前会先做 WAL 在线备份并导出待删行到 `artifacts/`；手工执行默认 dry-run，不要习惯性加 `--apply`。
- 后台列表 `listActivities()` 含下架/过期行且不走 30s 缓存，但前台 `getActivitiesWithState()` 有缓存；后台改完靠 `revalidatePath("/huodong")` 立即生效，缺任一处 revalidate 会出现「后台改了前台不变」。
- 活动 `key` 是唯一键：重复提交会走 `?error=duplicate`，不是覆盖更新；要改已有活动目前只能改库（后台没有编辑页）。
