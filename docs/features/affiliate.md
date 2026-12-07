# 联盟转链（affiliate）

## 入口

- 统一入口：`src/lib/affiliate.ts:98` `convertAffiliateLinks(content, opts)`，三平台并行（`:116-172`），单路异常只兜底自身（`guarded` `:90`）
- 实现：京东 `src/lib/jd-union.ts`（`convertJdShortLinks` / `parseJdShortLinks` `:228` / `readJdUnionConfig`）、拼多多 `src/lib/pdd-union.ts`、淘宝 `src/lib/tb-union.ts`；短链跟随 `src/lib/shortlink.ts`
- 跳转：`src/app/go/[id]/route.ts`（GET `:32`，302 在 `:97`）
- 入库：`src/lib/ingest.ts:348-352`（原链）、`:367-385`（转链后原地 UPDATE），调用点 `:360`（5s 预算）

## 命令

```bash
npm run affiliate:check                      # 只打印配置是否就绪（不请求、不写库）
npm run affiliate:backfill                   # 默认 dry-run
npm run affiliate:backfill -- --resolve      # 只解析短链，不需要凭据
npm run affiliate:backfill -- --apply        # 写库（需 provider 列存在）
npm run affiliate:report -- --days 7         # 只读报表
```

## 不变量（改动前必读）

1. **未配置 = 零请求**：三平台各自 `*_ENABLED=1` 且必填项全非空才启用（`.env.example:130-134`）。缺凭据时必须静默跳过，不能抛错阻断采集。
2. **详情页只渲染 `links[0]`**，因此 `getPost` 必须 `ORDER BY CASE WHEN provider <> '' THEN 0 ELSE 1 END, id ASC`（`src/lib/queries.ts:238`）。删掉这个排序会让转链按钮永久不可见。
3. **`provider` 非空 = 我方生成的推广链**（`schema.ts:61` 默认 `''`）。`/go` 只拦「`provider` 为空且目标是上游联盟域」的链接（`route.ts:60-69`），一律把 `u.jd.com` 当上游拦回会误杀京东 clickURL。
4. **短链解析必须防内嵌误判**：`embeddedInOtherUrl`（`jd-union.ts:220-226`）保证 `evil.com/u.jd.com/xxx`、`evil.com/x?u=https://item.jd.com/1.html` 不被当成正文链接。改动正则后必须跑 `tests/golden-snapshot.test.ts` 的 `links-embedded-in-other-url`。
5. **直链也要转**：`JD_DIRECT_RE`（`jd-union.ts:213-214`）负责 `item/pro.jd.com/<id>.html`，且字符类排除汉字与全角，避免「…html今天10点开抢」把中文吞进 URL。
6. **`3.cn` 仍标记 `supported:false`**：不猜 token，被既有测试锁定。要改先改测试口径（人工评审）。
7. `/go` 的跳转目标必须过 `allowedExternalUrl` + 动态源白名单（`route.ts:71-82`），失败 403；每次跳转 `trackClick`（`:84-95`）。

## 已知坑

- 三家网关从未真联调（无凭据），`affiliate:check` 只证明「配置缺失」，不证明「链路可用」。
- 京东必须显式提供 `JD_UNION_API_URL`，没有内置默认值。
- 淘宝 `TB_UNION_METHOD` 必填、不猜；`TB_UNION_SESSION` 过期会返回业务错误而不是 HTTP 错误，报表只看 code/msg。
- `u.jd.com` 抽样约一半链接是 PLUS 积分页/加密券页/直播页，解不出商品 → 转链失败属正常损耗，不要当成 bug 反复重试。
- `post_links` 无唯一索引，批量回补时要靠 `stripTrackingParams` 归一化判重，否则会堆重复行。
- 拼多多域名允许 `pinduoduo.com` / `yangkeduo.com`，但库内真实商品链接极少（正文多为聚合站详情页），转链前先确认真实商品链接比例。
- 京东 `promotionCodeReq` 里 `pid` 与 `subUnionId` 互斥（真实网关业务码 `2001214`）：带 `post_<id>` 归因时只发 `siteId+positionId+subUnionId`，无归因位时才发 `pid`；不要把三段 PID 和 `subUnionId` 同时下发。
- 京东 2024-12 起 `sceneId` 必填：`JD_UNION_SCENE_ID` 默认 `1`（只接受联盟商品 ID / `jingfen.jd.com/detail/<id>.html` 链接）；`2` 才支持主站 SKU，但需单独申请枚举权限，实测未开通时返回业务码 `2001706`。主站数字 SKU 用 `sceneId=1` 会返回 `2001707`。

## 采集/入库全覆盖（2026-12-06）

- 统一入口 `convertAffiliateLinks(content, opts)` 新增 `extraUrls`：正文 URL 字面量之外，还收 `item.url`、`sourceUrl`、后台手填 `linkUrl` 与导入前剥掉的 `<a href>`。过滤规则在 `affiliateExtraUrls()`：只要白名单商品域与 `u.jd.com` 7 位以上真短链；`3.cn`、`s.click.taobao.com` / `uland.taobao.com` / `m.tb.cn` / `p.pinduoduo.com` 等上游归因链、聚合站详情页（cjx8 / news.ixbk.net / weibo / smzdm）都不进转链输入。短链只交给 provider 跟随解析，不当商品链硬转；`pickShopLink` 优先级完全不变。
- `extractAnchorHrefs(html)` 在 `stripTags` **之前**提取绝对 http(s) href：`/api/import` 经 `affiliateUrls` 字段传给 ingest，RSS `content:encoded` 里的 HTML 由 ingest 直接从原始 description 提取。href 只喂转链，**不拼回 `posts.content`**，所以正文展示、悬停预览与 FTS 语义零变化；没有拼进正文是刻意选择的「最小增量」方案，无需在详情页额外显示一串 URL。
- 新增小工具文件 `src/lib/affiliate-store.ts`：`storeAffiliateLinks(postId, links)` 与 `convertAndStoreAffiliateLinks()` 在这里实现，三处写入共用；先 `stripTrackingParams` 归一化匹配同 `(post_id, raw_url)` 行并 UPDATE，找不到再 INSERT；`provider` 只由 converted 结果写入。无 converted 结果时连 SELECT 都不发，未配置 = 零请求零写库。单独成文件的理由：保持 `affiliate.ts` 不 import `db.ts`，让只做纯转链的 `affiliate.test.ts` 无需 `.ts` 解析钩子也能直接 import；写库调用方（ingest / detail-backfill / queries）的测试本来就有 loader。
- `affiliate-store.ts` 的 `convertAndStoreAffiliateLinks()` 统一采集 / 正文回填 / 后台建帖的单帖预算为 `INGEST_AFFILIATE_BUDGET_MS = 5_000`（不放宽到统一入口默认的 8s），provider 或 DB 异常只降级本次转链。`src/lib/detail-backfill.ts` 只在正文确实更新后补一次；`src/lib/queries.ts:createPost` 在插完原链行后同步补转链，调用方签名不变。
- 未覆盖：HTML 列表源 `fetchers.ts` 已经把列表项锚文本取成纯文本，href 在进入 ingest 前就丢了；本次不修改 `fetchers.ts`（不在授权范围），这类源仍只能靠 `item.url` / `sourceUrl` 参与转链。需要完整覆盖时，请在 `fetchers.ts` 的 HTML/RSS 解析处同样调用 `extractAnchorHrefs()` 并写入 `RawItem.affiliateUrls` 等价字段。
