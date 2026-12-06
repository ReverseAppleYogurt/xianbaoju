# 用户足迹（`/footprints`）

## 入口

- 页面：`src/app/(site)/footprints/page.tsx`（`dynamic = "force-dynamic"`，未登录跳 `/login?next=/footprints`）；第二页起走 `/footprints?cursor=<base64url>`，非法游标重定向回第一页。
- 入口：`src/components/masthead.tsx` 仅在 `currentUser()` 非空时渲染「浏览足迹」，移动端抽屉沿用顶栏链接。
- 写入：`src/app/(site)/p/[id]/page.tsx` 在拿到登录用户后调用 `markRead(user.id, post.id)`；游客不写库。
- 数据：`src/lib/queries.ts` 的 `markRead`（单条 upsert）与 `listFootprints`（按最近浏览倒序 + 游标续页）；游标编解码在 `src/lib/footprint-cursor.ts`；存储复用既有 `read_marks` 表，无新增迁移。

## 命令

```bash
npm test -- tests/footprints.test.ts          # 去重/刷新时间/跨用户隔离/已发布过滤/倒序/游标分页不重不漏
npm run e2e -- e2e/auth.spec.ts               # 登录后可见入口、详情页浏览出现在足迹页
npm run verify:constraints                    # block 规则基线
```

## 不变量（改动前必读）

1. 足迹只属于当前登录用户：所有查询与写入都带 `user_id`，`listFootprints` 不得返回别人的记录；对应 `tests/footprints.test.ts` 跨用户断言。
2. 同一帖只留一条足迹：写入必须用 `ON CONFLICT(user_id, post_id) DO UPDATE`，重复浏览刷新 `created_at` 而不是新增行；对应测试的「重开帖子」断言。
3. 只展示 `status = 'published'` 的帖子，草稿/回收站不进足迹；对应测试的草稿过滤断言。
4. 每页 200 条（`FOOTPRINT_PAGE_SIZE`），用 `(viewed_at, post_id)` 二元组游标续页；合法游标必须严格向后比较，非法游标重定向回 `/footprints`，不得把原始输入拼进 SQL。页面 `robots: { index: false }`，不进搜索引擎索引。
5. 详情页写足迹失败不能影响正文：调用点必须保留 `.catch`，否则数据库瞬时异常会让详情页 500。
6. 新路由必须同步 `src/lib/stat-collect.ts` 的 `STATIC_PAGE_ROUTES`，否则 `tests/stat-collect.test.ts` 的磁盘 ↔ 白名单双向反查会红。

## 已知坑

- `read_marks` 原本用于「列表已读变灰」，`/api/read` 的批量上报仍是 `INSERT OR IGNORE`；只有详情页打开会刷新时间，所以足迹排序等于「最近一次打开详情页」，不是「最近一次点击列表」。不要为了统一语义改批量上报的时间写入，那会放大写库开销。
- 用户数据导出/删除已覆盖 `read_marks`（`src/lib/queries.ts` 的 `buildUserDataExport` / `deleteUserAccount`），新增足迹字段时不要绕过这两条链路，否则用户注销后仍残留浏览记录。
- `fetch("/api/read")` 只返回 id 集合给前端变灰，不返回时间；足迹页走服务端 `listFootprints`，不要改成客户端拼接口。
- `read_marks.created_at` 精度只有秒，同秒浏览多条时仅靠时间翻页会漏项；游标必须带 `post_id` 做第二排序键。不要为了简化改成 `OFFSET`：浏览会刷新时间，翻页期间 offset 会重复或跳过记录。
