# 联盟转链（affiliate）

## 入口

- 统一入口：`src/lib/affiliate.ts:267` `convertAffiliateLinks(content, opts)`，三平台并行（`:267-380`），单路异常只兜底自身（`guarded` `:259`）
- 实现：京东 `src/lib/jd-union.ts`（`convertJdShortLinks` / `parseJdShortLinks` `:260` / `readJdUnionConfig`）、拼多多 `src/lib/pdd-union.ts`、淘宝 `src/lib/tb-union.ts`；短链跟随 `src/lib/shortlink.ts`
- 跳转：`src/app/go/[id]/route.ts`（GET `:32`，302 在 `:97`）
- 入库：`src/lib/ingest.ts:404-408`（原链）、`:416-430`（转链入库调用，内部原地 UPDATE），调用点 `:416`（5s 预算）

## 命令

```bash
npm run affiliate:check                      # 只打印配置是否就绪（不请求、不写库）
npm run affiliate:backfill                   # 默认 dry-run
npm run affiliate:backfill -- --resolve      # 只解析短链，不需要凭据
npm run affiliate:backfill -- --only-missing --limit 1000   # 只补「整帖还没有 provider 行」的存量积压
npm run affiliate:backfill -- --ids 463923,463049 --limit 500  # 定向只处理指定帖子 id（正整数、≤500、仍受候选/status 约束）
npm run affiliate:backfill -- --apply        # 写库（需 provider 列存在）
npm run affiliate:report -- --days 7         # 只读报表（京东订单按 ≤1 小时窗口分页拉取）
npm run orders:sync                         # 京东订单按更新时间增量同步到 data/affiliate-orders.json
```

## 不变量（改动前必读）

1. **未配置 = 零请求**：三平台各自 `*_ENABLED=1` 且必填项全非空才启用（`.env.example:157-166` 为 PDD 键；拼多多必填 `PDD_UNION_ENABLED=1` + `PDD_UNION_CLIENT_ID/CLIENT_SECRET/PID`，`PDD_UNION_API_URL` 与两个 method 有内置默认）。缺凭据时必须静默跳过，不能抛错阻断采集。
2. **详情页主 CTA 按可见文案去重后渲染多条**（`dedupeCtaByLabel`，`src/lib/post-cta.ts`；按 `provider + trim(label)` 只保留排序最前一条，label 为空时回退 `url:target_url`，最多 3 条；首条正常渲染 `btn-primary`、`is_broken` 时降级 `btn-ghost`，其余为 `btn-ghost`；v0.9.24 起多条可变现入口是有意设计），因此 `getPost` 仍须 `ORDER BY CASE WHEN provider <> '' THEN 0 ELSE 1 END, id ASC`（`src/lib/queries.ts`）保证推广行优先。删掉该排序会让推广行被普通链接挤出主 CTA。
3. **`provider` 非空 = 我方生成的推广链**（`schema.ts:61` 默认 `''`）。2026-12-14 起 `/go` **不再**按上游归因链拦回详情页：`provider` 为空、目标为上游联盟域的存量行也保持原链 302 放行（用户授权「转不了的保持原有链接」、默认直接放行，佣金归上游），仍须过 `allowedExternalUrl` + 动态源白名单闸门（非白名单 403）；`upstream_affiliate_blocked` 日志不再产生。`provider` 字段仍用于区分「我方推广行」优先展示/排序（`getPost`）与推广口径判定。
4. **短链解析必须防内嵌误判**：`embeddedInOtherUrl`（`jd-union.ts:252-258`）保证 `evil.com/u.jd.com/xxx`、`evil.com/x?u=https://item.jd.com/1.html` 不被当成正文链接。改动正则后必须跑 `tests/golden-snapshot.test.ts` 的 `links-embedded-in-other-url`。
5. **直链也要转**：`JD_DIRECT_RE`（`jd-union.ts`）负责 `item/pro(.m).jd.com` 直链，字符类排除汉字与全角标点（与 `inbound-links.ts` 对齐）；解析入口对京东官方 host 做 http→https 与 `@昵称` 截断（`stripShopMention` 覆盖 item 直链与 `pro(.m).jd.com/mall/active/...` 活动页；京粉 detail 紧贴 `@` 本来就不受影响），底层 `extractJdMaterialId` / `isJingfenDetailUrl` / `isJdLandingPage` 的 https-only 校验保持不变。
6. **`3.cn` 仍标记 `supported:false`**：不猜 token，被既有测试锁定。要改先改测试口径（人工评审）。
7. **`MAX_LINKS=8` 截断前按可转优先级分层**：tier0 为 sceneId=1 可转形态（u.jd.com 短链、`pro(.m).jd.com` 活动页、京粉 detail），tier1 为 `item(.m).jd.com` SKU 直链，tier2 为 `supported:false`（`3.cn` 等）；选满 8 条后仍按正文顺序返回，展示与既有断言口径不变。
8. `/go` 的跳转目标必须过 `allowedExternalUrl` + 动态源白名单（`route.ts:71-82`），失败 403；每次跳转 `trackClick`（`:84-95`）。

## 已知坑

- 三家网关中拼多多 2026-12-23 已用生产真实凭据联调：`pdd.ddk.goods.detail`（goods_sign）正常，`promotion.url.generate` 需先完成 clientId 绑定与 `pid+custom_parameters` 授权备案（否则 50001/20001「非多多客」或 50001/60001「未备案」），`goods_id_list` 已下线（40004/40005）。淘宝 2026-12-24 已用生产真实凭据联调万能转链（见「淘宝万能转链」一节）；旧权限包方法仍不可用。`affiliate:check` 只证明「配置缺失」，不证明「链路可用」。
- **本机令牌桶不是京东配额**：`JD_UNION_QPS` 默认 10（2026-12-11 从 2 调高）。旧值 2 在批量回填/多帖并发时会把「本机限流」直接记成 `failed`，实测 100 帖 dry-run 掉 93 条、调到 50 qps 后只剩不可转落地页的 ~19%。`requestPromotion` 现在遇到限流会按 `1/qps` 等一个槽位再申请一次（上限 1s），仍失败才记 `failed`。
- **`failed` 不等于接口坏了**：抽样中剩余失败几乎都是 `v.m.jd.com/landpage/cartShare.action`（购物车分享）与 `jingfen.jd.com/item?u_act_p=coupon&q=<加密>`（加密券页），`extractJdMaterialId` 解不出商品，属正常损耗；真正可转的是京粉 `detail/<数字或加密ID>.html` 与活动页。
- **回填脚本必须设 `busy_timeout`**：线上库与 web 进程共用同一个 SQLite 文件，better-sqlite3 默认 `busy_timeout=0`，写入撞上应用写锁会直接 `SQLITE_BUSY` 并中断整轮（实测 3000 帖批次跑到 966 行崩）。脚本已设 5000ms 并对单条写失败降级继续。
- 京东必须显式提供 `JD_UNION_API_URL`，没有内置默认值。
- 淘宝 `TB_UNION_METHOD` 必填、不猜；`TB_UNION_SESSION` 过期会返回业务错误而不是 HTTP 错误，报表只看 code/msg。
- `u.jd.com` 抽样约一半链接是 PLUS 积分页/加密券页/直播页，解不出商品 → 转链失败属正常损耗，不要当成 bug 反复重试。
- `post_links` 无唯一索引，批量回补时要靠 `stripTrackingParams` 归一化判重，否则会堆重复行。
- 拼多多域名允许 `pinduoduo.com` / `yangkeduo.com`。正文常见 `p.pinduoduo.com` 短链（302 落点为 `mobile.yangkeduo.com/duo_coupon_landing.html?goods_id=...&goods_sign=...`）与 `mobile.yangkeduo.com/goods.html?goods_id=...`；2026-12-23 生产只读查询已发布帖含拼多多链 7200 篇（`p.pinduoduo.com` 短链 5961、全库含 `goods_sign=` 1078；随采集增长以现场查询为准）。`file-link.pinduoduo.com` 与带 `group_order_id` / `groupN.html` 的是群订单页，不是单品，不参与 `parsePddLinks` / `pickShopLink`。
- 京东 `promotionCodeReq` 里 `pid` 与 `subUnionId` 互斥（真实网关业务码 `2001214`）：带 `post_<id>` 归因时只发 `siteId+positionId+subUnionId`，无归因位时才发 `pid`；不要把三段 PID 和 `subUnionId` 同时下发。
- 京东 2024-12 起 `sceneId` 必填：`JD_UNION_SCENE_ID` 默认 `1`（只接受联盟商品 ID / `jingfen.jd.com/detail/<id>.html` 链接）；`2` 才支持主站 SKU，但需单独申请枚举权限，实测未开通时返回业务码 `2001706`。主站数字 SKU 用 `sceneId=1` 会返回 `2001707`。

## 加密京粉 detail ID（2026-12-12 生产实证）

- `sceneId=1` 也接受 `https://jingfen.jd.com/detail/<加密联盟商品ID>.html`：detail 段为数字 6–20 位或 base64url 风格长 ID（`[A-Za-z0-9_]{40,80}`）。只放宽 ID 形状，`jingfen.jd.com/item/abc`、`utm_medium=jingfen` 等仍拒绝。
- 网关仍按商品当前推广状态判定，不是「加密 ID 都能转」：生产只读实证 40 个唯一加密 ID 中 39 个返回业务码 `2001104`「商品不在推广中」，仅 `SF4M9YtSAn1RYPmzxekrRYPmzxekr4_327oyiy9QuKUG6rsil` 成功返回我方 union-click 推广链。
- 不扩权、不用上游归因链：不改 `sceneId`、`sceneId=2` 与主站 SKU 闸门，也不把 `u.jd.com` / `3.cn` 等上游链当推广输入；转链仍由我方账号调网关生成 `clickURL`。

## 主站 SKU 与 sceneId（2026-12-08，2026-12-09 定策）

- **定策（2026-12-09 用户决定）**：不申请、不使用 `sceneId=2` 枚举权限；主站数字 SKU 无我方佣金是明确取舍，不是待办。详见 `docs/BUG经验录.md` 第九十一章。
- 生产固定 `JD_UNION_SCENE_ID=1`；主站数字 SKU（`item(?:.m)?.jd.com/<数字>.html`）在 `sceneId=1` 下不支持：转换层直接返回 `status: "unresolved"` + `reason: "scene2_required"`，**不发网关请求、不写 `post_links`、保留原链**；`u.jd.com` resolver 落地到主站 SKU 时同样适用（resolver 可以先跑，但落地后必须停）。
- 不把 `JD_UNION_SCENE_ID` 改成 `2`，也不要为「让 SKU 看起来能转」把测试里的 `sceneId:"2"` 用例改成 1 或放宽断言；`sceneId=2` 用例仅作为「若未来人类改主意」的回归保留。
- 平台事实（保留作背景，不作为行动项）：`sceneId=2` 未开通时网关返回 `2001706`，`sceneId=1` 下主站 SKU 返回 `2001707`；即使开通也需服务端显式改 env 才会走转换路径。
- 禁止用上游 `u.jd.com` / `3.cn` 短链替代我方佣金链接：那等于替上游结算，不是「可观测降级」。
- 判定入口：纯函数 `canPromoteInScene()`（`src/lib/jd-union-pure.ts`），在 `convertOne()` 构造缓存 key 与调用网关之前拦截；`ConvertResult.reason` 经 `AffiliateLink.reason` 透出，仅供观测，`converted` 与按钮选择逻辑不变。
- 运维口径：`post_links.provider` 为空且原链可点是**预期状态**，不按故障告警、不触发重试。

## cjx8 内容 → 我方推广链接（2026-12-07）

- OpenAPI 正文的 `<a href>` 在 `stripTags` 前由 `extractOpenapiAnchorHrefs()` 按来源页 origin 还原成绝对 URL，只放进 `affiliateUrls` 作为转链输入；不拼回 `posts.content`，正文/FTS/悬停预览语义不变。
- `affiliateExtraUrls()` 现在放行精确的 `jingfen.jd.com/detail/<数字或加密ID>.html`（sceneId=1 可下发的联盟商品链接）；`jingfen.jd.com/item/abc`、`utm_medium=jingfen` 等上游归因残留仍拒绝，`pickShopLink()` 也不把它当 `target_url` 展示。
- `convertAffiliateLinks()` 新增 `sourceUrls`：只对来源页同源、路径形如 `/link/<id>` 或 `/go/<id>` 的中转页做一次跟随解析；最终必须落在京东商品/活动页或京粉 detail 页。任意第三方链接不跟随，京东未配置时零请求。
- `convertOne()` 对已是最终商品/活动/京粉 detail 页的输入不再调 resolver，减少一跳并避免跟到风控页；缓存 key 加入 `sceneId`，防止切换 1/2 后复用旧结果。
- 仍受限（既定取舍）：主站数字 SKU / `3.cn` 不转我方推广链接；2026-12-09 用户决定不申请 `sceneId=2`，这些输入保持原链、`provider` 为空、零网关请求。收益只来自可转形态（京粉 detail、活动页、PDD/TB 配好后的形态）。不能把 cjx8 自带 `u.jd.com` 短链当收益来源——必须通过我方账号重新生成 `clickURL`。

## 采集/入库全覆盖（2026-12-06）

- 统一入口 `convertAffiliateLinks(content, opts)` 新增 `extraUrls`：正文 URL 字面量之外，还收 `item.url`、`sourceUrl`、后台手填 `linkUrl` 与导入前剥掉的 `<a href>`。过滤规则在 `affiliateExtraUrls()`：只要白名单商品域与 `u.jd.com` 7 位以上真短链；`3.cn`、`s.click.taobao.com` / `uland.taobao.com` / `m.tb.cn` / `p.pinduoduo.com` 等上游归因链、聚合站详情页（cjx8 / news.ixbk.net / weibo / smzdm）都不进转链输入。短链只交给 provider 跟随解析，不当商品链硬转；`pickShopLink` 优先级完全不变。
- `extractAnchorHrefs(html)` 在 `stripTags` **之前**提取绝对 http(s) href：`/api/import` 经 `affiliateUrls` 字段传给 ingest，RSS `content:encoded` 里的 HTML 由 ingest 直接从原始 description 提取。href 只喂转链，**不拼回 `posts.content`**，所以正文展示、悬停预览与 FTS 语义零变化；没有拼进正文是刻意选择的「最小增量」方案，无需在详情页额外显示一串 URL。
- 新增小工具文件 `src/lib/affiliate-store.ts`：`storeAffiliateLinks(postId, links)` 与 `convertAndStoreAffiliateLinks()` 在这里实现，三处写入共用；先 `stripTrackingParams` 归一化匹配同 `(post_id, raw_url)` 行并 UPDATE，找不到再 INSERT；`provider` 只由 converted 结果写入。无 converted 结果时连 SELECT 都不发，未配置 = 零请求零写库。单独成文件的理由：保持 `affiliate.ts` 不 import `db.ts`，让只做纯转链的 `affiliate.test.ts` 无需 `.ts` 解析钩子也能直接 import；写库调用方（ingest / detail-backfill / queries）的测试本来就有 loader。
- `affiliate-store.ts` 的 `convertAndStoreAffiliateLinks()` 统一采集 / 正文回填 / 后台建帖的单帖预算为 `INGEST_AFFILIATE_BUDGET_MS = 5_000`（不放宽到统一入口默认的 8s），provider 或 DB 异常只降级本次转链。`src/lib/detail-backfill.ts` 只在正文确实更新后补一次；`src/lib/queries.ts:createPost` 在插完原链行后同步补转链，调用方签名不变。
- 未覆盖：HTML 列表源 `fetchers.ts` 已经把列表项锚文本取成纯文本，href 在进入 ingest 前就丢了；本次不修改 `fetchers.ts`（不在授权范围），这类源仍只能靠 `item.url` / `sourceUrl` 参与转链。需要完整覆盖时，请在 `fetchers.ts` 的 HTML/RSS 解析处同样调用 `extractAnchorHrefs()` 并写入 `RawItem.affiliateUrls` 等价字段。

## 正文 /jump 归因（2026-12-08）

- 正文链接经 `/jump?u=...&p=<postId>` 中转：若原链仍是上游联盟归因链（如 `u.jd.com`）且同帖没有已落库的我方推广行（`post_links.provider <> ''`），**2026-12-14 起**（用户授权「转不了的保持原有链接」、默认直接放行）保持原链 302 放行、不记点击，不再 302 回 `/p/<postId>`（佣金归上游，用户明确不介意）；放行仍过 `resolveJumpTarget` 白名单闸门（非白名单 403、脏推广链回落原链）。有我方推广行且目标过白名单时跳我方 `target_url`；合法 postId 的 302 响应都会透传 `X-Jump-Post`（放行原链时亦然）。
- 点击记账只认「本次 302 确实由库内推广行胜出」：推广行命中、推广目标过白名单且等于实际跳转目标时才调用 `trackClick`；放行上游原链 / 403 / 429 / 空 `u` / 脏推广链回落都不记，统计失败吞掉不影响跳转。
- **2026-12-11 补口**：`renderContent` 的 `POST_JUMP_JD_HOSTS` 增加 `union-click.jd.com`、`jingfen.jd.com`、`item.m.jd.com`，并对有 postId 的 `u.jd.com` 任意 path（含 `/jda?p=` 非 7 位 token）统一走 `/jump`。此前这些形态在正文里是 `<a href="原链">` 直连，等于把上游点击链原样送出；现在全部经 `/jump` 的 provider 闸门（2026-12-14 起无我方推广行时保持原链放行、仍过白名单）。`opts.jumpJdShortWithoutPost:false`（活动页）仍然一律直连，不生成带 `p` 的假中转。
- 详情页主按钮改为「只给可结算链接」：`partitionCtaLinks` 用 `isMonetizableTarget` 分流，聚合站/微博/上游链降级成文末小字「查看原文」；详见 `docs/features/post-detail.md` 不变量 3。
- **站内 302 用相对 Location**（`src/lib/redirect.ts`）：反代下 `req.url` 可能是内部地址（实测 `https://0.0.0.0:3000/...`），`new URL(path, req.url)` 会把用户送到 0.0.0.0。`/jump` 与 `/go` 的「非法参数 / 查无行回首页」都改用 `redirectTo(path)`（2026-12-14 起上游链不再拦回详情页，回 `/p/<id>` 分支已删除）；外部目标仍走 `NextResponse.redirect(target.href, 302)`。
- 活动页没有帖子上下文，`renderContent` 传 `opts.jumpJdShortWithoutPost: false` 直连京东短链原链，不生成无 `p` 的假中转；正文与其他调用方默认行为不变。
- 尾部 `@` / `@昵称` 统一由纯函数 `stripShopMention()`（`src/lib/jd-union-pure.ts`）截断：渲染、`parseTbLinks` / `parsePddLinks` 入库解析、`stripTrackingParams` 共用，避免正文显示干净而 `raw_url` 仍带 `@Tom`；`stripTrackingParams` 先截再解析，`affiliate-store.ts` / `jump-link.ts` 的归一化键因此与干净 URL 收敛到同一行。只处理商品/短链 host（`u.jd.com`、`3.cn`、`taobao.com`、`yangkeduo.com` 等），按 pathname/searchParams 结构判断（query 需带 6 位以上商品 ID，path 需是京东商品直链或短链 token）；ID 后 query 值为 `share_*` / `spm` / `abbucket` 等追踪参数，或长度 ≥6 且含 `_`、`.`、`-` 的长值时按提及截断，`?id=1&x=a@b` 这类短值合法 query 里的 `@` 保留。
- **边界**：`stat_events` 只证明站内发生过点击，不等于成交；收益一律以联盟报表按 `post_N` 对账为准。详见 `docs/BUG经验录.md` 第八十四章。

## 独立物料广告与不透明跳转（2026-12-07）

> **2026-12-31 用户指令改版**：页面上的「相关好物 · 广告」淘宝物料位已整体换成「三平台热销 · TOP3」内容位——`src/components/tb-material-picks.tsx`（组件名与四页挂载 props 沿用）改为读取官方热榜频道里京东 / 淘宝 / 拼多多各平台 TOP1..TOP3 的最新已发布帖（`queries.getOfficialRankTopPicks`，最多 9 条，按平台固定顺序 + 名次升序，链接站内 `/p/<id>`），不再调用 `searchTbMaterials`、不再输出「广告 · 淘宝联盟提供」文案；`hideAds` 为真或无可用帖时返回 null。以下 `tb-material.ts` / `tb-material-keyword.ts` / `/link/<token>` 链路保留（存量 token 仍可 302、单测仍在），但页面组件已不再使用。

- 入口：`src/lib/tb-material.ts` 的 `searchTbMaterials()` 取淘宝联盟物料；`src/components/tb-material-picks.tsx` 渲染「相关好物 · 广告」；`src/lib/tb-material-keyword.ts` 提供静态固定类目白名单映射；挂载面为频道页 `/c/[slug]`、首页 `/`、搜索页 `/search`（仅 `category` 命中白名单时）与详情页 `/p/[id]`，均在 Feed/正文前（频道/首页/搜索 `limit=8`、详情 `limit=4`，按 `rotationKey` 在缓存结果内确定性轮换）。
- 首页/频道/搜索挂载位置在 `FilterBar` 与 `Feed` 之间（首屏可见），详情页在 `</article>` 之后、评论区之前；`hideAds` 为真时组件返回 null（零请求零输出）。
- 缩略图：仅当 `pick.pictUrl` 过 `canOptimize`（`image-hosts.ts` 白名单，alicdn 在内）时经 `imgProxyUrl` 生成同源 `/api/img?u=&s=`（CSP 是 `img-src 'self' data:`，禁止直连外链图床）；原生 `<img>` + `loading="lazy"`，失败只显示文字不阻断广告位。
- 轮换：纯函数 `rotateTbMaterialPicks(picks, count, seed)`（FNV-1a 确定性起点，环形取数，无模块级状态）；`rotationKey` 形如 `channel:<slug>:<page>` / `home:<page>` / `search:<page>` / `post:<id>`。
- 跳转：`src/lib/link-token.ts` 签发/校验 HMAC token，`src/app/link/[token]/route.ts` 校验后 302 到推广目标；URL 里看不到 PID、推广参数和明文目标，形式与 `/go/<id>` 一样不透明。
- token 语义：旧格式为 `base64url(UTF-8 目标 URL) + "." + 36 进制过期时间`，新归因格式为 `v1.<url>.<expiry>.tb-material.<category>.<sig>`，其中 `category` 必须是白名单类目且参与 HMAC；`sig = base64url(HMAC-SHA256(key, payload))`。base64url 是**可逆混淆，不是加密**：它隐藏肉眼可见的 PID / 推广参数，并靠 HMAC 防篡改；但任何持有链接的人都能解码出目标 URL，不能拿它当机密。需要强隐藏时必须改成服务端查表或真加密。
- 命令：`node --experimental-strip-types --test tests/link-token.test.ts tests/tb-material.test.ts tests/material-click.test.ts`（通过 `pretest` 随 `npm test` 执行，不触碰受保护的 `scripts.test`）。

### 不变量（改动前必读）

1. 未配置 = 零请求零输出：`TB_MATERIAL_ENABLED !== "1"` 或 `TB_MATERIAL_METHOD` 为空时 `readTbMaterialConfig()` 返回 null，组件渲染 null，不发任何上游请求。
2. 生产必须设置 `LINK_TOKEN_SECRET`；缺失时只用 `globalThis` 上的进程随机值兜底并告警，重启后旧 token 全部失效。禁止改成 `NEXT_PUBLIC_*` 或硬编码密钥。
3. `/link/<token>` 先验 HMAC、有效期、 payload 形状与归因类目白名单，再让目标 URL 过 `allowedExternalUrl(target, [])` 静态白名单；不得读取动态源白名单来放宽此路由。任何失败 fail-closed，不回显目标，响应带 `X-Robots-Tag: noindex, nofollow`。
4. 上游查询词只来自 `tb-material-keyword.ts` 的固定白名单映射（食品/母婴/家电/数码/家居/美妆 6 词）：`filters.category` 优先；无 category 时由静态 `CHANNEL_CATEGORIES`（频道 slug → 固定品类键）或 `DEFAULT_MATERIAL_CATEGORY="home"` 兜底；搜索页只在 `filters.category` 命中白名单时挂载。**任何用户搜索词 `q`、原始 slug 或未知字符串都不得进入物料 API 或 token 归因类目。** 组件缺失/非法 `category` 时 fail-closed 返回 null（不发起请求、不生成无归因 legacy token）；所有挂载点必须同时传 `materialSlotFor*` 返回的白名单 `category`。
5. 物料卡是独立广告，不是正文同款；卡片固定标注「广告 · 淘宝联盟提供 · 与本文内容无对应关系」（**2026-12-31 起随广告位改版下线**：`TbMaterialPicks` 现渲染官方热榜三平台 TOP3 站内帖，不再渲染该文案），`hideAds` 为真时整块不渲染。禁止把正文数字商品 ID 硬映射成物料 `item_id`。
6. 推广 URL 的协议相对形式 `//host/path` 统一补 https，优先券后链接，非法 host 直接过滤；签名/解析/网络错误一律降级为空数组，不阻断页面；失败分支 `console.warn` 只输出 `[tb-material] fetch failed: <固定错误类别>`，绝不打印 keyword/appKey/appSecret/sign（成功但空结果仍按 TTL 缓存）。
7. 缓存走 `cached()`，配置指纹只落 sha256 前缀；不引入模块级可变缓存，不 import `db.ts`，依赖可注入供离线测试。
8. 站内点击归因口径：点击经 `/link/<token>` 时写 `stat_events`，`kind=ui_click`、`target_type=link`、`channel_slug=类目`、`extra={feature:'tb-material',category}`（`category` 为频道类目）；它只用于统计广告位点击，与正文 `trackClick` 隔离。签名 payload 不含 `postId`，不要从 URL 反推成交；真实佣金一律以淘宝联盟报表为准。

### 已知坑

- 淘宝 27939 物料接口**已获批**（2026-12-09 生产网关实测：`material.optional.upgrade` + `q` 返回 success，`total_results≈9.8万`；`item.info.get` 对照返回业务码 15 而非权限码 11）；`item.convert` 仍业务码 11。**27939 是关键词搜索型接口，不支持单商品直转**（只传 `item_id` 报「参数 q 与 cat 不能都为空」），且物料 `item_id` 是加密串、无法与正文数字 ID 匹配——正文转链走 2026-12-24 获批的万能转链接口（见下节），不要再试图用 27939 做单商品直转。
- `TB_MATERIAL_METHOD` 不猜默认值：方法名按权限包发放，猜错只是业务错误。
- `LINK_TOKEN_SECRET` 与 `TB_MATERIAL_*` 已进 `.env.example` 与 `deploy/generate-secrets.mjs`。

### 开通淘宝物料广告位（已于 2026-12-09 执行完成）

> 原「仅人类执行」流程经用户明确授权后由 AI 代执行（2026-12-09）；以下为已落地的现场口径。

1. **权限与方法名**：27939 已批（见上）；`TB_MATERIAL_METHOD=taobao.tbk.dg.material.optional.upgrade` 实测可用。
2. **服务端 env**：`TB_UNION_APP_KEY` / `TB_UNION_APP_SECRET` / `TB_UNION_ADZONE_ID` 早在 2026-12-04 已写入；本次追加 `TB_MATERIAL_ENABLED=1` 与 `TB_MATERIAL_METHOD`（备份 `/srv/xianbaoju/.deploy-backup/env-bak-tb-20261209T213529Z/`）。
3. **容器重建**：`docker compose --env-file .env.local up -d --no-deps --force-recreate web-g` 先备后主，两容器 `printenv` 均 2 个 `TB_MATERIAL_*`，health 200，公网 200。踩坑记录：经 PowerShell→ssh 直传的 `printf "\n...\n"` 反斜杠被吃成字面 `n`，追加变成一行垃圾变量；必须用脚本文件（scp 后 bash 执行）或 base64 方式改远程文件。
4. **端到端验证**：`/c/baicai?category=food|digital|beauty` 均 200 且渲染「相关好物 · 广告」（各 8 个 `/link/` token）；抽一个 token 请求 `/link/<token>` 得 302 → `uland.taobao.com`，query 只有加密 `e` 参数（归因位封装其中，URL 层不可见）。
5. **收益归因核对（待办，人类）**：联盟后台点击报表是 adzone 归因的最终判据；先在 `/c/<slug>?category=<品类>` 页产生几次点击，再到阿里妈妈后台按时间窗核对 adzone `116355150401` 的点击数。`stat_events` 的 `kind='ui_click'`、`target_type='link'` 只证明站内点击。

- 未配置时：`TB_MATERIAL_ENABLED !== "1"` 或 `TB_MATERIAL_METHOD` 为空即零请求零渲染；没有渲染就没有点击，也不会产生收入。

## 淘宝万能转链（2026-12-24 实测口径）

- **权限**：淘宝联盟新增 scope `28308`（`taobao.tbk.dg.general.link.convert`，淘宝客-推广者-万能转链）已通过；`taobao.tbk.item.convert` 仍 `code=11`（`isv.permission-api-package-limit`）；`taobao.tbk.sc.general.link.convert` 需 session（`code=26`）。
- **生产配置**：`TB_UNION_ENABLED=1` + `TB_UNION_METHOD=taobao.tbk.dg.general.link.convert`（`TB_UNION_APP_KEY/APP_SECRET/ADZONE_ID` 沿用已有值；`TB_MATERIAL_*` 独立不动）。`TB_UNION_QPS` 默认 2 是本机令牌桶上限，全量回填若需调高，须按 `taobao.tbk.dg.general.link.convert` 自身的网关实测设定；此前「30 并发 0.6s 全部成功」是 27939 物料接口 `taobao.tbk.dg.material.optional.upgrade` 的探测结果，不能外推到万能转链 QPS。
- **输入形态与实测结果**：
  - `s.click.taobao.com/t?...` / `uland.taobao.com/...` 直接作为 `material_list` 送网关，成功返回 `coupon_short_url` / `cps_short_url` 等。
  - `m.tb.cn` / `s.tb.cn` 是 HTML 中间页（HTTP 200，含 `scanError.htm` 字样但通常同时带真实目标），先 GET 抓页抽出 `s.click.taobao.com/t?...` 或 `uland.taobao.com/...` 再送网关（实测 m.tb.cn 30/30、s.tb.cn 3/3 可提取，提取后 12/12 转链成功）。
  - `item.taobao.com` / `detail.tmall.com` / `chaoshi.tmall.com` 等带数字商品 ID 的直链走 `item_id_list`；`e.tb.cn` / `c.tb.cn` 页面抽出的商品 ID 实测多返回 `code=102 该商品已下架` / `107`，属商品失效而非链路问题。
  - 单次 `material_list` / `item_id_list` 上限 **5**（请求 6/7 只返回 5 条），代码按 ≤5 分批并去重；返回按 `input_material_url` / `input_item_id` 映射回原链接（等长时按位置兜底），目标优先级 `coupon_short_url` → `cps_short_url` → `coupon_long_url` → `cps_long_url`，逐个过 `validatePromotionUrl` 白名单；单条 `code` 非 0 记 `failed`，不影响同批其它条目。
- **不下发 `relation_id`**：实测带 `relation_id` 会报 `code=15 sub_code=52「当前pid非渠道专属推广位」`，故万能转链路径不传归因位（按 adzone 归因）；旧 method 路径保留既有 `relation_id` 行为与测试断言。
- **边界与兼容**：旧 method（`material.optional` / `item.convert` 等）路径保留不变；`TB_UNION_METHOD` 仍必填不猜，缺 method 即零请求。页面抓取默认 `defaultTbPageFetcher`：仅允许 `tb.cn` 域、入口 `assertPublicUrlDeep` 公网校验、`redirect: "manual"`、响应体 2MB 上限；`TbDeps.fetchHtml` 可注入离线测试（3xx 只解析 `location`，最多跟 2 跳 `tb.cn` 中间页，落到 `s.click`/`uland`/商品直链即采用）；`convertAffiliateLinks` 中由 `boundedTbFetchHtml` 与 transport/resolver 共享整轮预算（单帖默认 8s，入库 5s）。
- **全量回填注意**：淘宝帖约 12.7 万，主形态 `m.tb.cn` 10 万+，每条需一次 HTTP 抓页；`convertGeneral` 抓页按 `TB_PAGE_FETCH_CONCURRENCY=4` 并发波次推进（单页请求受 `config.timeoutMs` 约束），并与 transport/resolver 共享 `boundedTbFetchHtml` 的整轮 deadline（单帖默认 8s，入库 5s）；`rateLimit("tbunion")` 只在 `sendGeneralBatch` 网关调用处消费，抓页不占本机令牌桶。失败只影响单条（`unresolved` 抓不到目标 / `failed` 网关拒绝或限流）。
- **回归**：`tests/affiliate.test.ts` 新增万能转链用例（HTML 抽取、`material_list` + 无 `relation_id` + 签名、≤5 分批保序与单条失败、`item_id_list` + 非白名单候选跳过、抓页失败 `unresolved` 且零网关请求、302 跳 `s.click`）。

## 拼多多转链（2026-12-23 代码口径）

- **goods_sign 优先直转**：`parsePddLinks()` 从 URL 同时提取 `goods_sign`（键名大小写归一，`goodsSign` 也认）与 `goods_id`，返回对象无 sign 时不附加 `goodsSign` 字段（既有 `deepEqual` 锁定形状）。`convertOne()` 优先用 rawUrl 或短链 resolver 落地页里的 `goods_sign`，只调 `pdd.ddk.goods.promotion.url.generate`（`p_id` + `goods_sign_list` + `generate_short_url=true`）；仅有 `goods_id` 时才走兼容两步 `pdd.ddk.goods.detail`（参数 `pid`，不是 `p_id`）→ `goods_sign` → promotion。有 `goods_sign` 时不得再调用 detail。
- **`custom_parameters` 归因**：`buildPddCustomParameters()` 输出 `{"uid":"xianbaoju","sid":"post_<id>","sub":"post_<id>"}`（无归因位时 `{"uid":"xianbaoju"}`），UTF-8 字节 ≤64，超长逐级回退到 uid+截断 sub；`uid` 固定为渠道标识用于一次性授权备案（官方要求备案时 uid 与生链请求一致，其余 key 可加），`sid/sub` 用于按帖对账；`scripts/affiliate-report.mjs` 优先读 `.sub`，`.uid` 以 `post_` 开头时兜底。
- **限流与诊断**：`PDD_UNION_QPS` 默认 10；本机限流时等一个槽位（≤1s）重试一次，仍失败才 `failed`。网关失败输出脱敏 JSON `{"event":"pdd_union_failed","stage":...,"reason":...,"method":...,"httpStatus":...,"errorCode":...,"subCode":...,"message":...}`；诊断消息里的 clientSecret、完整 clientId、完整 pid 与 goods_sign 一律替换为 `***` 并截断，不打印 goods_sign；可通过 `PddDeps.onDiagnostic` 注入捕获（测试用）。缓存 key 含 `sign|gid` 类型、goods_sign/goods_id、pid、promotion 方法名与 subUnionId。
- **`p.pinduoduo.com` 双角色**：输入侧上游短链由 PDD provider 自己 `resolveShortLink` 后重转；我方目标也落在 `p.pinduoduo.com/...`，`validatePromotionUrl` 用 `jd-union-pure.ts` 的 `isUpstreamAffiliateUrl`（仅京东系）放行，禁止改成 `shop-link.ts` 的 `isUpstreamAffiliateLink`（会把所有 PDD 成功链全拒）。落库后 `provider='pdd'` 使 `isMonetizableTarget`、`/go`、`/jump` 通过，`linkLabel` 只作用于 `provider=''` 行。
- **真实网关实证（2026-12-23）**：① 未把 `client_id` 绑定多多进宝账号时所有 DDK 接口返回 `50001/20001 非多多客`，需在 `https://jinbao.pinduoduo.com/third-party/rank` 绑定；② 绑定后 `pdd.ddk.goods.detail`（`goods_sign`+`pid`）成功，但 promotion 报 `50001/60001 未传入已经授权备案过的相关参数`，需用 `pdd.ddk.rp.prom.url.generate`（`channel_type=10`、`p_id_list=[pid]`、`custom_parameters={"uid":"xianbaoju"}`）生成授权备案链接并让账号确认授权，再用 `pdd.ddk.member.authority.query` 查 `bind=1`；③ `goods_id_list` 已下线：detail 报 `40004`、promotion 报 `40005`，只接受 `goods_sign`；④ 诊断 `message` 优先取 `sub_msg`（真实原因），`error_msg` 常只有「业务服务错误」。
- **已知边界**：`extraUrls` 里的 `p.pinduoduo.com` 短链仍按既有测试（`tests/affiliate.test.ts` 额外链断言）丢弃，本轮只覆盖正文里的拼多多链接；`goods_id` 兜底两步因官网 `goods_id_list` 已下线，仅含 `goods_id` 无 `goods_sign` 的链接实际会失败并输出 `40004/40005` 诊断。相关回归在 `tests/affiliate.test.ts`（goods_sign 直转、短链落地页直转、detail 参数、诊断脱敏、缓存/限流）与 `tests/ingest.test.ts`（`file-link`/`group7` 不落主 CTA）。

## 唯品会联盟 PID 配置（2026-12-09）

- 渠道配置：`VIP_UNION_ENABLED=1` + `VIP_UNION_PID=<联盟推广位 PID>`，读取实现 `src/lib/vip-union.ts:readVipUnionConfig()`；任一缺失即返回 null，保持「未配置 = 零请求」不变量。
- 自检：`npm run affiliate:check` 会打印「唯品会 已启用（PID 已配置；API 转链未接入）/ 未启用」；PID 按脱敏规则显示，不回显完整值。
- 范围边界：本次只接入 PID 配置与可见性，不新增 `AffiliateProvider` 枚举、不改 `post_links` 语义、不调用唯品会 API，也不产生推广链接。媒体与推广位已在唯品会联盟后台审核通过，但完整 API 转链仍缺企业开发者认证、商务审核与 OAuth 授权，需另立变更。
- 部署 env：需在本地 `.env.local` 与生产 `/srv/xianbaoju/.env.local` 设置上述两项；`.env.example` 同步待补（该文件属禁读路径，需人类确认后再改）。

## 抖音联盟接入现状（2026-12-10）

- 当前代码只识别抖音商品域：`src/lib/shop-link.ts` 的 `SHOP_HOSTS` / `HOST_PLATFORMS` 与 `src/lib/post-platforms.ts` 已有抖音映射；`src/lib/affiliate.ts:273` 的三路并行只有京东、拼多多、淘宝，没有抖音 provider。
- 官方电商 CPS 在抖店开放平台/精选联盟开放平台，不在 `developer.open-douyin.com`；平台超管认证只给应用管理权，不等于电商 API 权限。
- 个人主体：抖客工作台可实名入驻并手动转链；官方 API 需企业/个体工商户应用、权限包与抖客角色授权；服务商接口定向邀约，仅团长可申请自研接口。
- 第三方聚合：大淘客主、好单库备；穿山甲是上游，API 有流量备案与佣金考核，不作个人起步方案。
- 落地约束：短位归因参数需先设计到 `postId` 的映射；只把 H5 链接写入 `post_links`；未配置零请求；method 不猜；密钥只进服务端 env。
- 完整决策与判据见 `docs/BUG经验录.md` 第九十九章。

## 上游任意短链先解回官方页（2026-12-10）

- **覆盖的入口域**：`src/lib/inbound-links.ts` 白名单 `3.cn / t.cn / dwz.cn / url.cn / suo.im / sourl.cn / w.url.cn`（后缀匹配、根路径不算），以及与 `sourceUrls` 同源的中转页（`/link|/go|/jump|/redirect/<数字>` 或 `/jump?u=`）。`u.jd.com / tb.cn / s.click.taobao.com / uland.taobao.com / p.pinduoduo.com` 不在 inbound 层跟随——它们仍由既有 provider 自行解析（`isProviderHandledUrl`），避免重复计费。
- **零请求门控**：`jd/pdd/tb` 三家配置在 `convertAffiliateLinks` 顶层各读一次；`anyProvider` 全空时跳过整个 inbound 解析（resolver 0 次、transport 0 次）。resolver 默认仍是 `shortlink.ts:resolveShortLink`，测试离线靠顶层 `resolveShortLink` 注入。
- **预算与并发**：每候选最多 1 次 resolver（1200ms 超时）；整轮 resolver 调用 ≤ `AFFILIATE_MAX_LINKS=8`（正文抽取窗口 `extractInboundUrls(body, INBOUND_SCAN_LIMIT=64)` 先扫描更多 URL，再只对已知短链/同源中转页等受控候选发起解析，仍最多 8 次）；所有受控候选 `Promise.all` 并发解析、保序收集、单条失败只丢自己；resolver 还受共享 `budgetMs`（默认 8s）的 `boundedResolve` 约束，候选级 signal 与整轮预算取更早到期者（`combineAbortSignals`，66119c2，2026-12-11），避免 1200ms 被整轮 8s 预算吞掉。
- **官方落地页白名单**：解析结果必须 `isOfficialAffiliateLanding` = `isAllowedUrl(u,[])` 且（京粉 `detail/<数字>.html` 例外放行，或 `isShopHost` 且非上游归因链）。上游归因链（`u.jd.com / 3.cn / tb.cn / s.click.taobao.com / uland.taobao.com / p.pinduoduo.com`）一律丢弃：**佣金必须归我方，绝不把上游联盟链当 target**。
- **无网络优先**：已知短链 / 同源中转页先 `embeddedTargetOf` 解包 `?url=` / `?u=`（最多两层、>800 拒绝）；目标已是官方落地页就直接收集，不发 resolver 请求。
- **`3.cn` 的两层分工**：`parseJdShortLinks` 对 `3.cn` 仍标记 `supported:false`（既有测试锁定，不猜 token）；inbound 层负责把 `3.cn` 短链跟随回官方页后再交给 provider。`isProviderHandledUrl` 对 `3.cn` 显式返回 false。
- **union-click.jd.com 只拦存量展示链**：`shop-link.ts` 的 `UPSTREAM_AFFILIATE_HOSTS` 加入 `union-click.jd.com`（后缀匹配，子域同拦），影响 `pickShopLink`、`linkLabel` 与 ingest fallback（三者均在 `provider` 判空之后生效，`provider` 非空的自家推广行照常放行）；2026-12-14 起 `/go`、`/jump` 不再调用 `isUpstreamAffiliateLink` 拦截回详情页。联盟网关返回值校验走 `jd-union.ts:isUpstreamAffiliateUrl`，不受影响（我方 clickURL 可能就落在 `union-click.jd.com`）。`union.click.jd.com`（无连字符，既有测试占位域）不匹配。
- **佣金边界（既定取舍）**：解析回主站数字 SKU（`item.jd.com/<数字>.html`）在 `sceneId=1` 下仍走 `scene2_required` 降级（不发网关、不产 `targetUrl`、保留原链）；淘宝正文同款转链权限受限（见「独立物料广告」一节）；拼多多未配置时零请求零结果。解析到非官方页（微博、聚合站等）不追加候选、不发网关。
- 回填脚本 `scripts/affiliate-backfill.mjs` 的 `CANDIDATE_SQL` 模式集中在静态 `CANDIDATE_PATTERNS`：通用短链域带 `%://<domain>/%` 前缀避免误伤（`3.cn` 收紧为 `%://3.cn/%`，不再命中 `tb3.cn`），并覆盖 `item.m/pro.m/jingfen.m.jd.com`；`HAS_SOURCE_URL` 时同组模式也匹配 `source_url`（老库无该列不拼条件），dry-run/apply 语义不变。支持 `--ids` 定向参数（逗号/空白分隔正整数、去重、≤500；非法/空/超限在打开数据库前 exit 2），仅追加 `AND id IN (?,...)`，不绕过 `status='published'` 等既有条件与幂等判重。已全部 converted 的帖子仍会被扫描（复用幂等判重跳过），后续如做预筛需保留二次运行 `converted=0 duplicate>0` 断言。
- 自检与对账工具：`scripts/affiliate-check.mjs` 在 `JD_UNION_SCENE_ID=1` 且未显式传 `AFFILIATE_TEST_MATERIAL` 时打印指引并以 exit 2 退出（不再默认用主站 SKU 撞 2001707）；同时输出 `TB_MATERIAL_*` 配置状态。`scripts/affiliate-report.mjs` 的京东订单查询已改用 `src/lib/jd-orders.ts`（2026-12-23 生产实测口径见下节）。

## 京东订单查询与佣金对账（2026-12-23 实测口径）

- **接口**：`jd.union.open.order.row.query`（`src/lib/jd-orders.ts`）。公共参数 `v=1.0`、`format=json`、`sign_method=md5`、`timestamp` 为北京时间 `yyyy-MM-dd HH:mm:ss`；业务参数 `360buy_param_json={"orderReq":{...}}`。
- **真实网关约束**（生产实测）：`startTime/endTime` 必须是 `yyyy-MM-dd HH:mm:ss`（传 `yyyyMMddHH` 返回 400 参数错误）；间隔超过 1 小时返回 453「查询时间范围超过1小时」；只能查最近 90 天；翻页看 `hasMore`。
- **响应解析**：顶层 key 是 `jd_union_open_order_row_query_responce`（官方拼写 responce，同时兼容 `_response`）→ `queryResult`（字符串化 JSON 或对象）→ 内层 `code=200`、`data` 为**扁平订单行数组**（订单与 SKU 同一行；同时兼容 `data.orderRowResp`）。字段含 `orderId/orderTime/finishTime/modifyTime/validCode/subUnionId/siteId/positionId/skuId/skuName/skuNum/price/estimateCosPrice/estimateFee/actualCosPrice/actualFee/commissionRate/finalRate`；`validCode` 16=已付款、17=已完成（完整映射见 `JD_ORDER_STATUS_LABELS`）。
- **佣金口径**：预估/实际佣金分别取 `estimateFee` / `actualFee`；`estimateCosPrice` 是计佣金额（不是佣金），旧报表用 `estimateCosPrice/actualCosPrice` 当佣金是 bug。`actualFee` 在确认收货前为 0。
- **脚本**：
  - `scripts/affiliate-report.mjs` 的京东段改为 `fetchJdOrderRows`（按 `--days` 切 ≤1 小时窗口、分页、`delayMs=120`），按 `subUnionId` 汇总 `lines/quantity/estimateFee/actualFee`。
  - `scripts/jd-order-sync.mjs`（`npm run orders:sync`，参数解析在 `src/lib/jd-orders-sync-args.ts`，实现在 `src/lib/jd-orders-sync-cli.ts`）按更新时间 `type=3` 增量同步：默认从快照游标 `cursorEnd` 回看 5 分钟重叠，无游标默认最近 24h；`--hours/--days/--from/--to/--type/--dry-run/--file/--delay-ms` 可覆盖（缺值或非正数 exit 2）；逐窗口原子写 `data/affiliate-orders.json`（临时文件 + rename），同 `orderId+skuId` 幂等覆盖，任一窗口失败停止并保留已成功窗口游标；不打印密钥/appKey/pid，不写主库、不改 schema。切换 `--type` 时建议配合 `--from` 显式范围，避免沿用另一口径游标。容器内执行 `docker exec -i ciying-web node --experimental-strip-types src/lib/jd-orders-sync-cli.ts`（runner 不带 `scripts/` 下除 `backup.mjs` 外的脚本，但已复制 `src/lib/`）。
- **后台查看**：`/admin/orders` 只读展示快照汇总与订单表（按订单号/商品名/`post_<id>` 过滤）。归因注意：`subUnionId` 需联系京东联盟运营开放白名单才回传；未开通时订单仍归我方 `siteId/positionId`，但该字段为空，页面归入「（无归因）」，只能按推广位 + 下单时间人工核对。京东联盟后台自身查看路径：`union.jd.com` → 效果报表 → 订单明细（推客推广订单明细），可按订单号/下单时间/推广位筛选，结算看结算中心。
- **已知下游**：`affiliate-report.mjs` 的拼多多订单接口若返回 `50001/2` 属方法/权限问题，与本模块无关；淘宝仍不猜订单接口。

## 评论链接转链（2026-12-23）

- **范围**：上游评论（ixbk / cjx8）与站内评论正文里的 URL 一律转链；在评论正文原位置（`[链接]` 占位）展示可点击链接，不进入帖子主 CTA 按钮区。
- **存储**：独立表 `comment_links`（migration v45 / `schema.ts`），列 `comment_id, post_id, slot, raw_url, target_url, provider, label`，唯一索引 `(comment_id, slot)`。`slot` 为评论正文中第几个 `[链接]` 占位（从 0 开始）。**不写 `post_links`**、不触发 `posts.monetizable` 触发器、不影响 `getPost` 的 CTA 排序、`/go` 与 `/jump`。
- **模块**：纯工具 `src/lib/comment-links.ts`（占位常量、URL 提取去尾标点、站内评论预处理 `prepareSiteComment`）；落库/转链 `src/lib/comment-link-store.ts`（`storeCommentLinkCandidates` → `convertPendingCommentLinks`，单次 `convertAffiliateLinks`、预算 `COMMENT_AFFILIATE_BUDGET_MS = 3_000`，未配置平台零请求，仅 `converted` 且过白名单才写回）；渲染 `src/lib/comment-render.ts`（先转义再按 slot 还原，输出前再过 `allowedExternalUrl`，未转链但白名单内的原链回落直链，非法/非白名单保持纯文本占位）。
- **解析**：`normCommentText` 内容口径与指纹不变（既有评论 `source_id` 稳定、不重复入库），新增 `parseCommentText` 同时返回 `links`；ixbk 的 `.tishi` 站方提示整块剔除后才提取链接，父评论与楼中楼回复各自归属自己的 `links`。
- **落库**：`saveUpstreamComments` 写入/补写评论链接候选并对整帖合并转链一次；站内评论 `addCommentAction` 仍拒绝「只有链接」的评论（提示与回填原文行为不变），通过后 `addCommentIfNotRecentWithId` 返回评论 id 再写 `comment_links` 转链，转链失败只降级。
- **清理**：`deleteComment` / `deletePost` / 演示数据清理（`demo-purge.ts`）同步清理 `comment_links`，避免孤儿行。
- **存量回补**：`scripts/comment-links-backfill.mjs`（默认 dry-run、`--apply` 才写库，`--source ixbk|cjx8|all`、`--limit`、`--ids`、`--delay`、`--force`）重新回访来源页，按 `source_id` 指纹匹配已有评论，写槽位并转链；cjx8 默认遵守 `CJX8_DETAIL_FETCH_DISABLED=1` 熔断，确需回补存量须显式加 `--allow-cjx8-fetch`（只作用于该脚本进程，不改常驻 web 进程 env）。`detail-backfill.ts` 的 ixbk 正文回填与 `backfillCjx8Comments` 也会经 `saveUpstreamComments` 自动补链。
- **边界**：评论链接点击不写 `link_clicks`（不进 `post_links` 口径），收益对账仍以联盟后台 `post_<id>` 归因为准。

## 微博商城链接解析转链（2026-12-31）

- **入口**：`src/lib/weibo-shop.ts`（纯逻辑 + 可注入 fetch，禁顶层 import db.ts，口径同 huodong-sync）：`isWeiboShopUrl`（host **恰为** `shop.sc.weibo.com`，子域伪装 `shop.sc.weibo.com.evil.com` 不匹配）、`resolveWeiboShopLink(url, deps)`（deps 注入 `{fetchNoRedirect, fetchText, signal}`）、`classifyJdLanding`、`cleanJdLanding`。单跳 3s、总预算 10s，任何一步失败/超时都返回 `{ok:false, reason}`，绝不抛出。
- **三跳链路**：蜘蛛 UA no-follow 商品页 → 302 `union-click.jd.com/jdc`（host 白名单 union-click.jd.com / u.jd.com / 3.cn）→ 桌面 UA GET jdc 抽 `var hrl = '<jda>'` → 桌面 UA + Referer=jdc no-follow GET jda → 302 真实京东落地（`item.jd.com/<数字>.html` / `pro(.m).jd.com/mall/active/<id>/`）。
- **UA 依赖是硬前提**：蜘蛛 UA（`Baiduspider/2.0`）是微博唯一放行的解析通道；微博若封蜘蛛 UA，第一跳会被 302 到 `passport.weibo.com` SSO（reason=`shop_redirect_not_union`），整条链路失效——已知坑，失效时只记 failed，不阻断采集、不写库。
- **集成（affiliate.ts）**：正文里 `isWeiboShopUrl` 的链接作为新候选源，解析出的京东落地页追加进转链输入走既有京东转链路径（与 u.jd.com 解析后转链同一路径）；京东任务里按 `stripTrackingParams(landing)` 把转链结果的 raw_url 重映射回微博商城原链，落 `post_links(provider='jd', raw_url=微博原链)`。**union-click / jda 中间链绝不落库**；京东未配置时零解析零请求；条数 ≤ `AFFILIATE_MAX_LINKS=8`、计入整轮预算（`deps.signal` 注入整轮 deadline）；`jd-other` 落地不送网关。解析失败维持现状（不转、不阻断）。`ingest.ts` 零改动——`convertAndStoreAffiliateLinks(content)` 的 content 已覆盖。
- **已知渲染边界（html.ts 只读确认，未改）**：详情页正文链接重写走 `renderContent` → `shouldJumpViaPost`（`POST_JUMP_JD_HOSTS` 等 host 白名单），`shop.sc.weibo.com` 不在其中，微博链接仍渲染为直连原链、不生成 `/jump?u=<微博原链>&p=<postId>`；因此微博原链的 post_links 行不会被正文 /jump 命中（详情页直达按钮不受影响，`provider='jd'` 行照常进主 CTA）。要让正文微博链接走中转需在 `POST_JUMP_*` 增加 `shop.sc.weibo.com`（html.ts 在 write_paths 之外，由 Root 决策）。
- **正文渲染（2026-12-31 追加授权，已落地）**：`shop.sc.weibo.com` 已加入 `html.ts` 的 `POST_JUMP_JD_HOSTS`，正文渲染走 `/jump` 命中我方转链行——详情页正文里的微博商城链接在有 postId 时生成 `/jump?u=<商城原链>&p=<postId>`，命中同 `raw_url` 的 `provider='jd'` post_links 行；库内无对应行时保持原链放行（仍过白名单闸门），不记点击（2026-12-14 口径，见「不变量」第 3 条）。
- **回填脚本**：`scripts/weibo-shop-backfill.mjs`（口径仿 official-rank-dedupe-cleanup：`--dry-run` 默认、`--apply` 单事务 + BUSY 退避、`--self-test` :memory: stub 自测含事务回滚、`--limit=N`）。幂等判据：同帖已有归一化 raw_url 相同且 `provider <> ''` 的行则跳过。只写 post_links、不写 posts（无 FTS 探针需求）。京东联盟未配置时先打 stderr 警告（转链会全部 failed）。
## 无链商品帖自动挂拼多多推广链（autolink，2027-01-01）

- **定位**：只兜「真没链」的帖子（`post_links` 无 `provider!=''` 行，且无商品域 raw 链接 `isProductDomainRawUrl`），不改常规 URL 转链优先级。统一挂接在 `convertAndStoreAffiliateLinks`（`src/lib/affiliate-store.ts` `maybeAutolinkPdd`）内，采集入库（`ingest.ts`）、手动建帖（`queries.ts` `createPost`）、正文回填（`detail-backfill.ts`）三个入口自动生效；写库仍走 `storeAffiliateLinks` 收口（白名单 + `stripTrackingParams` + `monetizable` 触发器），只写 `post_links` 不写 `posts`。
- **双开关 fail-closed**：必须同时 `AUTOLINK_ENABLED=1` 且 `AUTOLINK_PDD_ENABLED=1`（严格等于 `"1"`）且 `readPddUnionConfig()` 非空才启用；任一不满足 `readAutolinkConfig()` 返回 null，零请求零写库。异常双层 catch 降级，绝不影响入库主流程，共享 `INGEST_AFFILIATE_BUDGET_MS` deadline。
- **严格候选判据（`src/lib/autolink.ts`，纯判据模块不 import `db.ts`）**：
  1. `autolinkGate`：标题（或正文首行）抽出 `<正数>元` 价格 `extractPostPrice`；命中黑名单词（签到/抽奖/红包/活动/线报/教程/软件/攻略/邀请/兼职/返利）即 skip。
  2. `pdd.ddk.goods.search` 关键词搜索（`searchPddGoodsByKeyword`，顶层参数 `pid`/`keyword`/`page=1`/`page_size=10`/`custom_parameters`；`keyword = tokens.join(" ")`，method 可用 `PDD_UNION_METHOD_KEYWORD` 覆写）。注意：直接调 `searchPddGoodsByKeyword` 若不传 `deps.transport` 默认 `NOOP_TRANSPORT` 返回 `[]`；生产 `autolinkPdd` 内部已注入 `createFetchTransport()`，写独立探针必须显式传 transport。
  3. `candidateMatchesTokens`：短 token（纯拉丁/数字或 ≤3 字）精确包含；≥4 字中文 token 要求 ①内部规格数字锚点（`3瓶`/`860g`/`145ml` 等）逐一精确出现 ②bigram 覆盖率 ≥ `AUTOLINK_BIGRAM_CONTAINMENT`（0.75）。解决中文无空格导致整串促销尾词卡死，同时防「3瓶套装误配单瓶」。
  4. 价格闸门 `priceWithinTolerance`：`|候选现价 - 帖价| / 帖价 ≤ 0.30`（`AUTOLINK_PRICE_TOLERANCE`）。
  5. 唯一强候选 `selectAutolinkCandidate`：过全部闸门的候选必须恰好 1 个；0 个（`no_candidate`）或 ≥2 个（`ambiguous_candidates`）一律 skip，宁缺毋滥；缺 `goodsId`/`goodsSign` 也 skip。
  6. 现场生链与守卫：只走 `convertPddLinks`（goods_sign 直转），产出 `target_url` 必须过 `isPddPromotionTarget`（https 且 host 恰为 `mobile.yangkeduo.com`，query 同时含 `pid` 与 `goods_sign`）；每帖最多 1 条 `provider='pdd'` 行（兜底 label `去拼多多购买`）。
- **上游风控与排障口径（2027-01-01 生产实证）**：
  - `pdd.ddk.goods.search` 返回 `errorCode=50001 subCode=40009`「当前duoId因大量调取商品接口但出单较少被限制使用」时，`searchPddGoodsByKeyword` 降级返回 `[]`，`autolinkPdd` 最终 `reason` 也是 `no_candidate` —— **不能只凭 `no_candidate` 认定真无匹配商品**，必须查日志中的 `{"event":"pdd_union_failed","stage":"keyword_search",...}`（含 `errorCode`/`subCode`/`message`）。
  - 一旦触发 40009 duoId 风控，继续批量试跑搜索会加重「大量调用不出单」风控指标；应立即把双开关关回 `0`（**2027-01-01 起生产 `.env.local` 双开关保持 `0` 关闭**），待上游限制解除并经小样本验证后再开启。开关与 `.env.local` 备份位置见 `docs/BUG经验录.md` 第一百七十九章。
- **存量回填脚本 `scripts/autolink-backfill.mjs`**：
  - 默认 dry-run（`readonly` 连接零写库）；`--apply` 才 `busy_timeout=10000` + 每帖独立事务内幂等复检后 `INSERT INTO post_links (post_id, raw_url, target_url, provider)`（只写 `pdd` 行）。
  - 候选 SQL：近 7 天（`datetime(created_at,'+8 hours') >= datetime('now','-7 days')`）`published`、无 `provider!=''` 行、无商品域 `raw_url`（SQL GLOB 粗筛 + JS `isProductDomainRawUrl` 精确复检）；`--limit`（1..1000 默认 200）/`--sample`（0..100 默认 20）/`--offset`；config 为 null 时在打开 DB 前 exit 2（`autolink_config_missing`）。
  - 容器内运行（CD 镜像不保证带该脚本，走宿主挂载卷 `/srv/xianbaoju/data/` = `/app/data/`）：把脚本 `install` 到 `/srv/xianbaoju/data/autolink-backfill.mjs`，在 active 容器执行 `node --experimental-strip-types /app/data/autolink-backfill.mjs [--apply]`，用完删除副本；`../src/lib/autolink.ts` 从 `/app/data/` 或仓库 `scripts/` 解析均指向同一模块。
- **测试**：`tests/autolink.test.ts` 挂 `package.json` 的 `test` 与 `pretest` 双清单；`autolinkPdd` 支持 `candidates` / `search` 注入便于纯离线单测。
