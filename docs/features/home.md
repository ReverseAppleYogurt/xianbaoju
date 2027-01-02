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
11. **首页独立三平台热销 TOP3 内容位**：`Feed` 与 `Pagination` 之后（首页信息流最底部）挂载 `TbMaterialPicks`（组件名与 props 不变：`materialSlotForCategory(filters.category) ?? defaultMaterialSlot()`，`limit=8`，`rotationKey=home:<page>`，`hideAds` 时整块不渲染）；**2026-12-31 用户指令起**该组件改读官方热榜频道京东/淘宝/拼多多各平台 TOP1..TOP3 最新已发布帖（`queries.getOfficialRankTopPicks`，最多 9 条，链站内 `/p/<id>`），不再请求淘宝物料、无可用帖时零输出；**缩略图不显示**（2026-12-31 用户指令：上游原图 18 KB–1 MB/张、9 张约 2.3 MB 且代理不缩放/服务端零缓存，只渲染文字行）；它与 Feed 内 admin 推广位相互独立，不改变「首页 Feed 零图单行」不变量 3。
12. **时间段筛选按发布时间下推 SQL**：`dateFrom` / `dateTo` 只接受真实日历日期 `YYYY-MM-DD`（站点时区；非法/空白按不限制，起止反转自动交换），按 `p.published_at` 含首尾整天过滤（`dateFrom 00:00:00` ～ `dateTo 23:59:59`，参数化占位符，不拼接用户输入）；`includeExpired` 等其他查询不受影响；时间段生效时 `ftsUnsupportedFilter` 强制「搜索词 + 时间段」回退 LIKE 分支，避免 FTS 分支只带过期截止、静默丢掉发布时间条件。频道页订阅表单以 hidden 透传这两个字段。
13. **首页右栏顺序：热门排行 + 查看完整排行 → 分享本站（5 平台分享栏：微信/微博/QQ/小红书/抖音 + 扫码直达 https://xianbaoju.com/ 的 SVG 二维码）→ QQ 群扫码进群**；页脚原外部群链接改为指向 /about/group 的扫码进群入口；群二维码复用 groupQrImageSrc/isSameOriginGroupQr/imgProxyUrl 清洗链，默认 public/group-qr.jpg；首页二维码由 `src/lib/site-qr.ts` 零依赖生成 `data:image/svg+xml`，符合 CSP `img-src 'self' data:`，不新增外部请求、不依赖 `NEXT_PUBLIC_*`、不替换群二维码 `public/group-qr.jpg`；此为新用户指令覆盖旧『二维码只在 /about/group』口径。Feed 零图单行不变量 3 不变（二维码在右栏，不在 Feed）。
14. **两个新筛选全部留在 URL query**：`showExpired=1`（checkbox「显示已失效」）由 `parsePostFilters` 解析、`page.tsx` 传给 `listPosts({ includeExpired: filters.showExpired })`，默认关闭（失效帖默认不进列表）；`hideDuplicates=1`（checkbox「隐藏疑似重复」）由 `Feed` 在水合后按 `detectDisplayDuplicates(items)`（默认阈值 0.90、价格差 >15% 跳过）隐藏命中的普通帖，置顶帖始终保留。两者都进 `hasPostFilters` / `postFilterQuery` / `postFilterCacheKey`，翻页、分享链接与缓存隔离不丢条件，且筛选生效时 `liveEnabled={!hasPostFilters(filters)}` 关闭 SSE 自动追加。
15. **列表自动识别角标与菜单分享（均水合后生效，SSR 首帧一致）**：`describeInvalidReason` / `isPostInvalid` 产出「已失效」角标（`title` 带具体原因或 90 天启发式文案），`detectDisplayDuplicates` 产出「疑似重复」角标（`title` 带最佳 peer 标题与相似度）；行尾「⋯」菜单（与右键/长按共用）提供「分享这条」，优先 `navigator.share`，不支持或非 AbortError 失败时回退复制链接并提示，菜单不使用 `data-share`。Feed 零图单行不变量 3 不变。
16. **品类落地页与列表页 SEO 由 `buildListingSeo` 单一真值源收口**（`src/lib/listing-seo.ts`）：首页与 `c/[slug]` 的 `generateMetadata` 均调用它。首页仅合法 `category` 且无其他筛选/排序参数时是「品类落地页」——用 `CATEGORY_SEO`（6 个白名单品类：food/baby/appliance/digital/home/beauty）输出独立 `title`/`description`、canonical `/?category=<key>`（含页码）并 `index,follow`；页面 H1 与 `ItemList` 用白名单品类名（不把原始 query 写进 HTML）。任一其他筛选/排序/非法 category/组合参数（含频道页 `?category`）一律 `noindex,follow` 且 canonical 回收到干净页；`page > INDEXABLE_PAGE_LIMIT(10)` 的深分页 `noindex,follow`（查询上限仍 200，见不变量 2）；空频道 `post_count === 0` 也 `noindex,follow`。所有分支补回 `application/rss+xml` alternates（Next 16 页面级 `alternates` 会整对象替换根布局声明）。品类入口由 `/nav`「按品类浏览」与 `sitemap.xml` 6 条 `/?category=` 提供；分享栏仍为 `utmMedium="site"`，不改变既有五平台分享口径。
17. **站内详情链接新窗行为变化（2026-12-27，2026-12-28 补齐 Ranking）**：`src/components/feed.tsx`、`src/app/(site)/rank/[window]/page.tsx`、`src/app/(site)/deal-rank/page.tsx`、`src/app/(site)/low-price/page.tsx` 四个来源的站内 `/p/<id>` 链接均**不再**带 `target="_blank"`，在同窗回访；站外链接继续保持新窗 + `noopener`。`Feed` 的 `.item-meta` 已移出主详情 `<a>`，频道名在 `channel_slug` 存在时渲染为独立 `<Link href="/c/{slug}">`（避免 `<a>` 嵌套），此时主链接 `flex: 1 1 0`、`.item-meta` 同排显示；`src/lib/feed-items.ts` 的 `toFeedItems` 透传 `channel_slug`（短串，RSC 体积权衡可接受），因此首页/频道/搜索首屏 SSR 的频道名即走该内链，仅 `channel_slug` 为空时回退为 `<span className="source-name">`。右栏 `Ranking` 组件的 `/p/` 链接也已在 2026-12-28 去掉 `target="_blank"` 并纳入 `tests/traffic-internal-links.test.ts` 的 `SOURCES`，五个来源统一同窗内链；`src/app/(site)/huodong/page.tsx` 筛选变体（`cat`/`official`）同样收口为 `noindex,follow` + canonical `/huodong`，干净页保持可索引。
18. **默认分享图与站内发现入口**：根布局默认 OG/Twitter 图片回落到 `/opengraph-image`（`src/app/opengraph-image.tsx`，next/og 1200×630 PNG 位图，不依赖外部图片/字体；`NEXT_PUBLIC_OG_IMAGE_URL` 可覆盖），openGraph/twitter 均写全尺寸与 alt。站内发现入口新增 `/nav` 6 品类锚文本、`Ranking`「完整排行 → `/rank/1h`」、footer/sidebar 的 `/deal-rank`、`/low-price`、`/subscribe`、`/rss.xml` 链接；`sitemap.xml` 静态页补 `/deal-rank`、`/low-price`、`/help` 与 6 品类入口；`robots.txt` 屏蔽 `/feedback`，仅上述 5 个端点（`src/app/(site)/c/[slug]/rss.xml`、`/sitemap-index.xml`、`/sitemap/posts/[page]`、`/llms.txt`、`/llms-full.txt`）在 `max-age` 外追加 `stale-while-revalidate=600`，`/rss.xml` 与 `/sitemap.xml` 保持精确 `public, max-age=300`（既有契约锁定）。Feed 零图单行不变量 3 与右侧排行前 10 不变量 10 不变。
19. **关键词单一真值源（2026-12-30）**：全站关键词统一取 `src/lib/seo-keywords.ts`（`SITE_CORE_KEYWORDS` 139 项、`KEYWORD_GROUPS` 7 组、`pageKeywords(...parts)` 去重上限 40、`describeActivity()` <=160 字无裸 URL）；根布局 `layout.tsx`、`src/lib/listing-seo.ts`、`manifest.ts` 与各静态/动态 `generateMetadata` 只追加 `keywords`，既有锁定的 title / description / canonical / robots 一字不改。`siteJsonLd()` 的 WebSite 增 `keywords` 与可检索范围说明，`buildLlmsText()` 导语补关键词与搜索维度、`## 主要页面` 补 `/huodong`。
20. **活动/评论可检索入口与站内搜索（2026-12-30）**：`src/app/(site)/huodong/page.tsx` 前 10 条 `Event` JSON-LD（带 nonce）且 ActivityCard 标题走站内 `<Link href="/huodong/{id}">`；新建 `src/app/(site)/huodong/[id]/page.tsx`（严格正整数、非法 / 未开始 / 已过期 / `is_active=0` 均 `notFound()`、`Event` JSON-LD、openGraph 必须带 `images`/`url` 防止 Next 16 整对象替换丢 `og:image`），`sitemap.xml` 仅追加进行中活动 `/huodong/{id}`（`lastmod: isoDay(start_at)`，staticPages 块逐字未变）。`/search` 在 Feed/Pagination 后 SSR 追加「活动与评论搜索结果」（站内 `/huodong/{id}` 与 `/p/{id}#comment-{id}` 链接），页仍 `noindex,follow`；扩展检索只查已发布评论与进行中活动，6 处 `LIKE ? ESCAPE '\\'` 防 `%`/`_`/`\` 通配误伤，FTS 不覆盖活动/评论。
21. **实时增量 = SSE 主通道 + 断线退避重连 + 轮询仅兜底（2027-01-02）**：`feed.tsx` 的 `es.onopen` 停掉 `POLL_MS` 轮询并重置退避（SSE 正常时零轮询请求）；`es.onerror` 恢复轮询兜底并按 `SSE_RETRY_BASE_MS=5s` 起步、指数退避、`SSE_RETRY_MAX_MS=60s` 封顶重连 SSE——禁止退回「断线后永久纯轮询」的旧行为（用户体感「半天不刷新」的根因之一）。源码契约锁在 `tests/feed-merge.test.ts` 末条。隐藏页签仍 `stopLive()` 零请求。

## 已知坑

- `src/components/quick-grid.tsx` 是**孤儿组件**（全仓无 import），`globals.css` 里还留着 `.quick-grid` 样式。不要因为「看到组件」就以为首页在用它。
- `Ranking` 现在用于首页右栏（前 10）与频道页 `src/app/(site)/c/[slug]/page.tsx`（原有 20 条）；详情页只用 `rankPosts("6h")` 做推荐，不渲染该组件。
- PWA/serviceWorker 只在 `/settings/notify` 的 `push-opt-in.tsx` 里注册，首页不注册。
- 首页 `getActiveAds().catch(() => [])` 吞异常：广告表异常时首页仍可打开，但也意味着广告挂掉不会报错，需要看 `/admin/ads` 或日志。
- 分页超过上限（>200）会被夹住而不是 404，写测试时不要假设越界会 404。
