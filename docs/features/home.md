# 首页列表（`/`）

## 入口

- 路由：`src/app/(site)/page.tsx`（`export const dynamic = "force-dynamic"`，`page.tsx:12`）
- 组件：`src/components/channel-bar.tsx`（频道横栏）、`filter-bar.tsx`（品类/平台/价格/时间段/券/隐藏广告/显示已失效/隐藏疑似重复筛选）、`feed.tsx`（列表 + 失效/疑似重复角标 + 广告插位 + 行尾操作菜单含「分享这条」）、`pagination.tsx`（数字分页）、`ranking.tsx`（右侧热门排行，前 10）、`share-bar.tsx`（5 平台分享栏）、`site-qr-card.tsx`（右栏扫码直达 https://xianbaoju.com/ 的 SVG 二维码）、`group-qr-card.tsx`（右栏 QQ 群扫码进群卡片）、`back-to-top.tsx`（站点 layout 挂载：滚动超过 400px 后在右下角固定显示，点击平滑回顶）
- 数据层：`src/lib/queries.ts` → `listPosts`（`:101`，未缓存实现 `:116`）、`getChannels`（`:67`）、`getPlatforms`（`:89`）、`getActiveAds`（`:1005`）、`rankPosts`（`:385`，15s 缓存）
- 行转换：`src/lib/feed-items.ts` 的 `toFeedItems`；URL 解析/拼装：`src/lib/post-filters.ts`；展示层判定：`src/lib/post-validity-display.ts`、`src/lib/dedupe-display.ts`

## 命令

```bash
npm run dev:restart        # 改完代码重启 dev（禁止 dev 运行时 next build）
npm run smoke              # 首页/详情/接口冒烟
npm run seo:audit          # 首页元信息、sitemap、robots、JSON-LD 结构断言
```

## 不变量（改动前必读）

1. **默认列表排序为 `p.is_pinned DESC, monetizable DESC, p.published_at DESC, p.id DESC`**（`queries.ts` 的 `feedSelect` / `postOrderBy`）：置顶仍最高；`monetizable=1` 表示存在我方转链（`post_links.provider <> ''`，与详情页 `clicks_monetized` 同口径），这类帖子排在普通帖之前，组内按发布时间 / id 倒序。显式价格排序保留价格为主键、全文检索保留相关度 `hits.score` 为主键，转链只作次级键，不覆盖用户主动选择的排序语义。SSE 增量与轮询结果经 `mergeFeedItems` 按同一口径插入（字段由 `toFeedItems` 与 `FeedEvent` 透传）。任何文档/文案不得写成「纯按发布时间倒序」。
2. **每页 50 条**（`PAGE_SIZE = 50`，`queries.ts:43`），页码参数名 `page`，页码上限 200（`:127`、`:200`）。改这两个数字必须同步 `tests/paging.test.ts` 与分页组件断言。
3. **首页是零图单行 SSR**：`Feed` 不渲染缩略图；`post_images` 只服务详情页。恢复首页配图会直接拉低 LCP 与首屏条数。群二维码在右栏（非 Feed），不破坏本条不变量。
4. **频道横栏只显示前 16 个 `post_count > 0` 的频道**（`page.tsx:85`）。
5. **广告位最多插 1 条，且在 Feed 内**（`page.tsx:83`、`:122`；`feed.tsx:465-478`）。`?hideAds=1` 时必须整条消失。
6. **JSON-LD 必须带 nonce**（`page.tsx:87-102`），序列化只走 `jsonLdSafe`。手写 `<script type="application/ld+json">` 会被 CSP 拦掉。
7. 页面无 `export const revalidate`；缓存只来自 `queries.ts` 的短 TTL `cached()`：listPosts 5s / channels 10s / platforms 30s / ads 30s。
8. **品类筛选是关键词 OR LIKE**（`post-categories.ts` 白名单：食品/母婴/家电/数码/家居/美妆），无 DB 字段、无需回填；品类生效时 `ftsUnsupportedFilter` 强制搜索回退 LIKE，否则 FTS 分支会静默丢条件。
9. **收藏只有服务端一条链路**：列表与详情页不再渲染游客 localStorage 星标；点「收藏」走 `toggleFavoriteAction` 写 `favorites` 表并刷新 `/favorites` 的数据（未登录先跳登录），`/interest` 与 `/api/starred` 已删除。旧的浏览器本机星标**不会**自动迁移到收藏。`getPostsByIds` 保留给后台统计/反馈页使用，不是收藏接口。
10. **首页右侧热门排行固定前 10**：`page.tsx` 传 `limit={10}`，`ranking.tsx` 按 `limit` 裁展示；数据源 `rankPosts("1h")`（15s 缓存），查询失败降级为空不拖垮首页。切 1h/3h/6h 走 `/api/rank`，仍只显示前 10。桌面 ≥1061px 贴右 sticky（栏宽 `clamp(260px, 22vw, 300px)`），≤1060px 落到列表下方。
11. **首页独立淘宝物料位**：`Feed` 与 `Pagination` 之后（首页信息流最底部）挂载 `TbMaterialPicks`（`materialSlotForCategory(filters.category) ?? defaultMaterialSlot()`，`limit=8`，`rotationKey=home:<page>`，`hideAds` 时整块不渲染，未配置 `TB_MATERIAL_ENABLED`/`TB_MATERIAL_METHOD` 零请求零输出，只传固定白名单词/类目，绝不传搜索词或用户输入）；它与 Feed 内 admin 推广位相互独立，不改变「首页 Feed 零图单行」不变量 3。
12. **时间段筛选按发布时间下推 SQL**：`dateFrom` / `dateTo` 只接受真实日历日期 `YYYY-MM-DD`（站点时区；非法/空白按不限制，起止反转自动交换），按 `p.published_at` 含首尾整天过滤（`dateFrom 00:00:00` ～ `dateTo 23:59:59`，参数化占位符，不拼接用户输入）；`includeExpired` 等其他查询不受影响；时间段生效时 `ftsUnsupportedFilter` 强制「搜索词 + 时间段」回退 LIKE 分支，避免 FTS 分支只带过期截止、静默丢掉发布时间条件。频道页订阅表单以 hidden 透传这两个字段。
13. **首页右栏顺序：热门排行 + 查看完整排行 → 分享本站（5 平台分享栏：微信/微博/QQ/小红书/抖音 + 扫码直达 https://xianbaoju.com/ 的 SVG 二维码）→ QQ 群扫码进群**；页脚原外部群链接改为指向 /about/group 的扫码进群入口；群二维码复用 groupQrImageSrc/isSameOriginGroupQr/imgProxyUrl 清洗链，默认 public/group-qr.jpg；首页二维码由 `src/lib/site-qr.ts` 零依赖生成 `data:image/svg+xml`，符合 CSP `img-src 'self' data:`，不新增外部请求、不依赖 `NEXT_PUBLIC_*`、不替换群二维码 `public/group-qr.jpg`；此为新用户指令覆盖旧『二维码只在 /about/group』口径。Feed 零图单行不变量 3 不变（二维码在右栏，不在 Feed）。
14. **两个新筛选全部留在 URL query**：`showExpired=1`（checkbox「显示已失效」）由 `parsePostFilters` 解析、`page.tsx` 传给 `listPosts({ includeExpired: filters.showExpired })`，默认关闭（失效帖默认不进列表）；`hideDuplicates=1`（checkbox「隐藏疑似重复」）由 `Feed` 在水合后按 `detectDisplayDuplicates(items)`（默认阈值 0.90、价格差 >15% 跳过）隐藏命中的普通帖，置顶帖始终保留。两者都进 `hasPostFilters` / `postFilterQuery` / `postFilterCacheKey`，翻页、分享链接与缓存隔离不丢条件，且筛选生效时 `liveEnabled={!hasPostFilters(filters)}` 关闭 SSE 自动追加。
15. **列表自动识别角标与菜单分享（均水合后生效，SSR 首帧一致）**：`describeInvalidReason` / `isPostInvalid` 产出「已失效」角标（`title` 带具体原因或 90 天启发式文案），`detectDisplayDuplicates` 产出「疑似重复」角标（`title` 带最佳 peer 标题与相似度）；行尾「⋯」菜单（与右键/长按共用）提供「分享这条」，优先 `navigator.share`，不支持或非 AbortError 失败时回退复制链接并提示，菜单不使用 `data-share`。Feed 零图单行不变量 3 不变。

## 已知坑

- `src/components/quick-grid.tsx` 是**孤儿组件**（全仓无 import），`globals.css` 里还留着 `.quick-grid` 样式。不要因为「看到组件」就以为首页在用它。
- `Ranking` 现在用于首页右栏（前 10）与频道页 `src/app/(site)/c/[slug]/page.tsx`（原有 20 条）；详情页只用 `rankPosts("6h")` 做推荐，不渲染该组件。
- PWA/serviceWorker 只在 `/settings/notify` 的 `push-opt-in.tsx` 里注册，首页不注册。
- 首页 `getActiveAds().catch(() => [])` 吞异常：广告表异常时首页仍可打开，但也意味着广告挂掉不会报错，需要看 `/admin/ads` 或日志。
- 分页超过上限（>200）会被夹住而不是 404，写测试时不要假设越界会 404。
