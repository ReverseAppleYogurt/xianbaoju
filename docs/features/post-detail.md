# 详情页（`/p/[id]`）

## 入口

- 路由：`src/app/(site)/p/[id]/page.tsx`（`dynamic = "force-dynamic"`，`:24`）
- 同目录：`actions.ts`（点赞/收藏等 Server Action）、`comment-form.tsx`、`loading.tsx`
- 分享栏：`src/components/share-bar.tsx`（`ShareBar`，替代原 `ShareButton` / 通用「分享本文」按钮）。详情页操作区在「复制链接」之后、「收藏」之前提供 5 平台分享按钮（微信/微博/QQ/小红书/抖音）：微博/QQ 走官方分享跳转，微信/小红书/抖音复制链接并给出提示；UTM 按平台 id 区分（`utm_source` 带平台 id），原通用「分享本文」按钮由平台栏替代。紧随其后是 `src/components/post-share-extras.tsx`（`PostShareExtras`，系统分享 + 扫码分享本条），纯函数见 `src/lib/post-share.ts`
- 自动识别与相似推荐：`src/lib/post-validity-display.ts`（`isPostInvalid` / `describeInvalidReason`）、`src/lib/similar-posts.ts`（`findSimilarPosts`）
- 详情页操作区只保留登录态服务端收藏（`toggleFavoriteAction` → `/favorites`），未登录点击跳转登录；原来的游客「标记兴趣」（`star-button.tsx`，写 localStorage）已移除，旧的本机星标不会自动迁移到收藏；外链直接用 `<a target="_blank" rel="nofollow ...">` 打开，已移除「即将离开本站」确认弹层。
- 登录用户打开详情页会调用 `markRead(user.id, post.id)` 写入浏览足迹（`/footprints`），游客不写；足迹写失败被 catch 掉，不影响正文渲染。详见 `footprints.md`。
- 数据：`src/lib/queries.ts` 的 `getPost`（`:226-258`）、`getComments`（`:260-268`）、`getRelated`、`isFavorited`
- 渲染：正文 `src/lib/html.ts` 的 `renderContent`（`:99-111`）、`renderInline`（`:119-135`）；图集 `src/components/post-gallery.tsx`（客户端灯箱）

## 命令

```bash
npm run smoke                                  # 覆盖 /p/<id> 200 与关键元素
npm test -- tests/post-images.test.ts          # 图集抽取/过滤纯函数
npm test -- tests/golden-snapshot.test.ts      # 图集与短链解析黄金快照
npm run e2e                                    # 详情页交互（灯箱、评论）
```

## 不变量（改动前必读）

1. **图集 SQL 固定**：`WHERE post_id = ? AND status = 'ok' ORDER BY sort ASC, id ASC LIMIT 9`（`queries.ts:242-247`），取回后还要过 `isStorableImage`（`:248`）。
2. **老帖回退只有一个分支**：`post_images` 为空时回退 `posts.image` 成单元素图集，且必须同样过 `isStorableImage`（`:249-256`）。历史上 `posts.image` 是绕过 `post_images` 校验的旁路，别重新打开它。
3. **主按钮只给可结算链接**：`partitionCtaLinks(post.links)`（`src/lib/post-cta.ts`）按 `isMonetizableTarget`（`src/lib/shop-link.ts`）分成 `primary` / `source`；`primary[0]` 才是 `btn-primary`（`page.tsx` 的 post-actions 段）。聚合站（cjx8/news.ixbk/smzdm）、微博与上游联盟链一律进 `source`，降级成文末 `dim` 小字「查看原文」。判定口径：`provider` 非空（我方推广链）或落地页是商品域且非上游归因链；空串/非法 `target_url` 一律 false（否则 `/go` 会 403）。`getPost` 必须让 `provider <> ''` 的转链行排最前（`queries.ts` 的 `ORDER BY CASE WHEN provider <> '' ...`），否则主按钮拿不到转链行。
   - 同 provider + 同展示文案的多条 CTA 只渲染排序最前一条：`partitionCtaLinks` 后先过 `dedupeCtaByLabel(primary)`（文案 `trim` 后比较，`label` 为空回退 `url:target_url`），`btn-primary` 取去重后首条、其余同文案不再进 `btn-ghost`；不同文案仍保留多条（`v0.9.24` 起「多条可变现转链入口」是有意设计，上限 3），只按用户可见文案去重、不按 URL 去重，避免丢变现机会。回归判据：`/p/517926` 操作栏从 3 个同文案「去京东购买」按钮降为 1 个。
   - 「推广」标签只在 `shouldShowPromotionTag(link.provider)` 为真（`provider` trim 非空）时渲染；`provider` 为空的商品域直达主按钮不标「推广」，按钮结构与 `rel` 不变。
   - 没有 `primary` 时不再渲染醒目的出站按钮：只保留 `dim` 原文入口 + 「本条暂无直达链接」提示；「复制链接」也只在有 `primary` 时出现。
   - 详情页点击数展示 `post.clicks_monetized`（只算 `provider <> ''` 行的 `clicks_clean`），`title` 里同时给出含原文点击的 `clicks_clean`，避免把「离开本站」的点击算成转链。
   - 详情页 `</article>` 之后、评论区之前挂载「三平台热销 · TOP3」内容位（组件仍名 `TbMaterialPicks`，`defaultMaterialSlot()`，`limit=4`，`rotationKey=post:<id>`，`?hideAds=1` 隐藏；2026-12-31 起改读官方热榜三平台 TOP1..TOP3 站内帖，不再请求淘宝物料，无可用帖时零输出）。
4. **正文安全模型是「纯文本入参 + 全量转义 + 白名单 URL」**（`html.ts:52-62`、`:119-135`），不是 DOMPurify。不要改成直接塞 HTML。
5. **两组 JSON-LD（Article + BreadcrumbList）与所有内联 `<script>` 必须带 `nonce`**（`page.tsx:149-196`、`:200-204`），非安全序列化会触发 CSP 拒绝并让富媒体结果消失。
6. **评论上限 200 条**（`getComments` 默认 `limit = 200`，`:260`），取回后 `reverse()` 保证「旧在上」。
7. 软 404：`status != 'published'` 的帖子返回 `noindex,follow` 元信息而不是 500（`page.tsx:60-64`）。
8. 灯箱切图必须循环：末张的下一张回第一张，首张的上一张回末张；底部按钮、舞台左右空白点击与左右方向键共用同一组回调，切图后缩放和位移复位，拖动图片后的 click 不得误切图。灯箱默认以 fit 屏（zoom=1）最小态打开，放大是显式动作：舞台右侧居中 ＋/－ 按钮（竖排，±0.5，1..4 夹紧，回到 1 时复位居中）或点击灯箱图片（放大到 2 / 还原到 1），拖拽误触由 `suppressClick` 抑制。
9. **尾部 `@` / `@昵称` 由 `stripShopMention`（`src/lib/jd-union-pure.ts`）统一截断**：渲染（`renderInline`）、淘系/拼多多入库解析、`stripTrackingParams` 共用同一份判定，只在商品/短链 host 上截断且要求 `@` 前是 ID/token；`?x=a@b` 这类查询中间的 `@` 必须保留。
10. **评论正文链接按占位槽位渲染，且与主 CTA 隔离**：`getComments` 会从独立表 `comment_links` 附加 `links`，详情页评论正文用 `renderCommentContent(c.content, c.links)`（先转义、按 `[链接]` 顺序匹配 `slot`、输出前过 `allowedExternalUrl`，非法/非白名单保持纯文本占位）。评论链接**不得**写入 `post_links` 或影响 `posts.monetizable` / 主按钮选择；站内评论仍拒绝「只有链接」并保留已输入原文。
11. **便捷分享独立于 5 平台分享栏**：`PostShareExtras` 用 `data-post-share="system"` / `data-post-share="qr-toggle"` 两个按钮，不再挂 `data-share`（详情页 `data-share` 仍恰好 5 个）。系统分享走 `buildSystemShareText(title, url)`（仅 http/https 有效，非法协议清空 `text`/`url` 但保留安全 trim 标题），`navigator.share` 不支持或失败（非 AbortError）回退复制「标题 + 链接」并短暂显示「已复制」；扫码分享走 `postQrDataUrl(postId)` 生成 `data:image/svg+xml,` 内联 SVG（二维码内容由 `postShareUrl` 生成，只接受正整数 id → `https://xianbaoju.com/p/<id>`，非法 id 返回空串不渲染破图），`alt="扫码打开本条线报"`，无 `<script>` / 内联 style / 外部请求，符合 CSP `img-src 'self' data:`。二维码图片在点击扫码分享后才渲染，SSR 首帧只输出两个 `data-post-share` 按钮与 `aria-expanded="false"`。
12. **自动识别失效原因与「相似线报」**：`isPostInvalid` / `describeInvalidReason` 与列表同口径（`invalid_score >= INVALID_HIDE_SCORE(50)`，或 `expiry_confidence === 2` 且 `expires_at` 已过），命中时操作区渲染 `自动识别：<原因>`（`source_dead`→源站失效、`expired`→已过活动期、`comment_dead`→评论反馈已失效、`stale`→长期未更新、`no_image`→缺少图片，未知码→已失效；非失效返回空串不渲染）。「相似线报」由 `findSimilarPosts(post.id, post.title, post.price)` 在 `getSimilarTitles(title, 60)` 召回后按入库 B12 同口径（价格差 >15% 跳过、`similarity >= 0.82`）精排，排除自身、按分数降序最多 5 条，与「同频道线报」独立展示。
13. **OG 位图与代理图（2026-12-27）**：`SITE_OG_IMAGE = ${normalizeSite(SITE_URL)}/opengraph-image`，对应 `src/app/opengraph-image.tsx` 的 next/og 1200×630 PNG 位图（纯 CSS 几何底纹 + 系统字体栈，不请求外部图片/字体；`NEXT_PUBLIC_OG_IMAGE_URL` 仍可覆盖，根布局 openGraph/twitter 写全 `width/height/alt`）。详情页 `generateMetadata` 的 `og:image` / `twitter.images` 取合规首图（`isStorableImage`）后统一经 `imgProxyUrl()` 输出 `/api/img` 同源签名代理绝对地址，无合规图回退 `SITE_OG_IMAGE`；`alternates` 保留 `/rss.xml`、`/p/<id>.md`、`/p/<id>.facts.json`（Next 16 的 `alternates`/`twitter` 均为整对象替换，不能只写其中一项）。多实例/蓝绿并行时各实例 `IMG_PROXY_SECRET` 必须一致，否则代理图跨实例 403。
14. **失效帖 noindex 与 `/feedback` 抓取预算收口**：`generateMetadata` 对 `isPostInvalid(post)` 的帖子追加 `robots: { index: false, follow: true }`（正文仍返回 200，避免过期/失效内容继续被收录）；`postId` 非法或帖子不存在时在 metadata 阶段 `notFound()` / 返回 `noindex,nofollow`（不变量 7 的既有断言不放宽，此处仅补充当前 `generateMetadata` 对不存在帖的 `follow:false` 行为）。详情页 `/feedback?post=` 链接带 `rel=nofollow`；`/feedback` 页自身 `noindex,nofollow`，且 `src/lib/seo-geo.ts` 的 `BLOCKED_PATHS` 含 `/feedback`（`*` 与全部 AI 放行 UA 组均 `Disallow: /feedback`），用于切断 7d 74915 次 `/feedback?post=`（其中 71141 次爬虫）的抓取预算消耗。
15. **帖子二维码 / 系统分享 UTM 与站内详情链接新窗变化**：`PostShareExtras` 调用 `postQrDataUrl(postId, "qr_post")` 与 `postShareUrl(postId, "system_share")`，经 `withEntryUtm` 复用 `withShareUtm` 的安全白名单写入 `utm_source=qr_post|system_share`、`utm_medium=post`、`utm_campaign=share`；`navigator.share` 不支持或失败（非 AbortError）时的「标题 + 链接」复制兜底使用同一条带 UTM 的 `systemShareUrl`；`postId` 非法仍返回空串、不渲染破图，二维码仍是 `data:image/svg+xml,` 内联 SVG、SSR 首帧只输出两个 `data-post-share` 按钮（不变量 11 的 CSP/首帧断言不变）。站内回访侧，`feed.tsx`、`rank/[window]/page.tsx`、`deal-rank/page.tsx`、`low-price/page.tsx` 的站内 `/p/` 详情链接不再新窗；详情页 `/go/` 推广与原文外链仍保持 `target="_blank" rel="nofollow noopener noreferrer"`；右栏 `ranking.tsx` 的 `/p/` 链接仍为 `target="_blank"`（当前未改范围）。
16. **Comment JSON-LD 与逐条锚点（2026-12-30）**：`generateMetadata` 追加 `keywords`（取 `src/lib/seo-keywords.ts` 的 `pageKeywords`），`Article` 增 `keywords` 与 `commentCount`；JSON-LD 数组为 `[Article, BreadcrumbList, ...Comment]`（`commentJsonLd()` 输出 schema.org `Comment`、`/p/{id}#comment-{id}` 锚点、作者、`dateCreated`、`isPartOf`），仍走 CSP `nonce` + `jsonLdSafe`，无 `offers`/`brand`、保留 `isBasedOn`。评论区容器 `id="comments"`、每条评论 `id={`comment-${c.id}`}`，供站内 `/p/{id}#comment-{id}` 与 `Comment` 结构化数据直达；时间统一经 `isoStamp()` 输出 `+08:00` ISO 8601（不变量 5 的「两组 JSON-LD + nonce」口径仅补第三类 Comment，不放宽既有断言）。
17. **活动详情与检索边界（2026-12-30）**：活动实体为 `Event` JSON-LD（`/huodong/{id}`、`startDate`/`endDate`/`keywords`，仅进行中活动进 `sitemap.xml` 且非法 / 未开始 / 已过期 / `is_active=0` 均 `notFound()`；Next 16 `openGraph` 整对象替换必须补 `images`/`url`）；`/search` 的「活动与评论搜索结果」只链到 `/huodong/{id}` 与 `/p/{id}#comment-{id}`，页仍 `noindex,follow`。评论与帖子检索条件为 `cm.status='published' AND p.status='published'`，6 处 `LIKE ? ESCAPE '\\'` 防通配误伤；评论上限不变量 6 仍为 200 条，FTS 未覆盖评论与活动。

## 已知坑

- **评论可能为空且属预期**：cjx8 详情页回访已按决策熔断（`src/lib/cjx8-comment-sync.ts:59`，`CJX8_DETAIL_FETCH_DISABLED=1`），采集时也不再同步（`src/lib/ingest.ts:311`、`:324-332` 打 `cjx8_comment_sync_skipped`）。不要把它当 bug 去「修」成抓 HTML 或加 cron。
- 图集只收 https：http 图床会在入库时被丢弃（`src/lib/post-images.ts:72-90`）。上游换域名后「图没了」先查这里再看代理。
- 搜狗/豆瓣代理图会被解包成内层原图（`post-images.ts:39-70`）；内层是 http 时退回外层 https 代理地址，不是丢弃。
- 详情页正文里的 `union-click.jd.com`、`jingfen.jd.com`、`item.m.jd.com` 与 `u.jd.com`（含 `/jda?p=` 这类非 7 位 token）在有 postId 时都改写为 `/jump?u=...&p=`。**2026-12-31 起新增** `shop.sc.weibo.com`（微博商城商品页，加入京东组）：商品页已由 weibo-shop 解析转链（落库 `provider='jd'`、`raw_url`=商城原链），正文链接走 `/jump` 才能命中 post_links 我方推广行；蜘蛛 UA 解析口径见 `docs/features/affiliate.md`。**2026-12-14 起口径**（用户授权「转不了的保持原有链接」、默认直接放行）：库里没有我方推广行时，上游归因链保持原链 302 放行（佣金归上游，用户明确不介意），不再拦回详情页；放行仍须过 `resolveJumpTarget` 白名单闸门（非白名单 403、脏推广链回落原链）。同帖有我方推广行（`provider <> ''`）时仍优先跳我方推广链。`upstream_affiliate_blocked` 日志（原仅 `/go` 产生）不再产生。
- 灯箱支持滚轮缩放（1–4 倍）、指针拖拽与循环切图（`post-gallery.tsx`），改 `overflow` 锁时要成对释放，否则整页无法滚动；点图片两侧空白切图依赖舞台的 `click`，拖拽超过 4px 时须抑制这次 click。灯箱 `z-index: 2100` 必须高于 sticky 顶栏(100) 与上班模式退出条(2000)，否则右上关闭按钮会被盖住点不到。
- 正文图集是小缩略图流（`.post-gallery` flex wrap，图高 ≤150px、≤640px 视口 ≤110px），点击缩略图进灯箱看原图（原图 URL 与缩略图相同，缩略图加载即预载高清，灯箱秒开）；调缩略图尺寸时勿动 `.lightbox*` 规则，灯箱默认态就是 fit 屏最小图，缩放上限 4、下限 1；改缩略图/灯箱样式时勿动 `.lightbox*` 既有规则。
