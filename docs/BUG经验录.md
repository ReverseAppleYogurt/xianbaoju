
## 一百八十一、微博链接全形态复查与微博原文 permalink 保守补链（含评论隔离、同帖去重与并发幂等口径）

### 181.1 口径纠偏：只查 shop.sc.weibo.com 不等于「微博链接全局复查」
- 用户指出 `/p/667177` 仍有微博链接。实测该帖正文有两条裸 `weibo.com/<uid>/<bid>`（「淘宝秒杀6-3红包」「领15-6券」）与一条 `s.click.taobao.com`，后者已转 `provider='tb'` 走 `/jump`，两条微博 permalink 无推广行且页面直出 `<a href>`。
- 根因：前几轮全局复查把「微博商城回填」的 `isWeiboShopUrl`（仅 `shop.sc.weibo.com`）误当成「微博链接」全集，将裸 `weibo.com` 归为「原文标注不转链」。全库交叉统计纠正：裸 `weibo.com/<uid>/<bid>` 命中 **6499 帖**（近 30 天 4748、近 7 天 1019），与 667177 同型（已有 tb/jd/pdd 推广行仍含微博链接）**4730 帖**；10 条跨日期抽样页面 100% 直出原链，`post_links` 中 23425 条同类行 provider 全空。
- 可行性边界实测：蜘蛛 UA `Baiduspider/2.0` 请求 `m.weibo.cn/detail/<bid>` 返回 200，可从 `$render_data[0].status.text` 免登录抽出正文内链；桌面 UA 撞 `passport.weibo.com` SSO 访客墙。25 个近 30 天同型 bid 分层抽样：9 个（36%）含京东活动链（2/2 三跳落 `pro.m.jd.com/mall/active/` = `kind=active`），4 个淘宝券、11 个纯口令、1 个 blocked。近 30 天按 base62 bid 去重后唯一 bid 仅约 126 个，回填重复抓取成本远低于帖数。
- 人类确认口径为「保守补链」：只把最终落京东官方活动页（`canPromoteInScene("1","activity")=true`）的内链补成 `post_links` 推广行，**不改正文原文、不放宽 `allowlist.ts`/`html.ts`/`isWeiboShopUrl`、不动 `sceneId=1`**；淘宝券、纯口令、主站数字 SKU 一律 skip。

### 181.2 实现与防误转要点（0a284af）
- 新增 `src/lib/weibo-post-link.ts`（纯逻辑+注入 fetch，顶层不 import `db.ts`）与 `scripts/weibo-post-backfill.mjs`，改 `src/lib/affiliate.ts` 与 `package.json`（仅追加测试清单）+ 新测试，共 5 文件 +1521/-3；本地全量 1359/1359，五路 workflow 全绿。
- 关键判据：① 只支持 9 位 base62 bid 的 `weibo.com/<uid>/<bid>`，13 位数字 mid 会落「微博-出错了」不支持，`m.weibo.cn/detail/` 只作抓取源并归一化 raw_url；② 落地必须同时满足 `classifyJdLanding.kind==="active"` + `extractJdMaterialId.type==="activity"` + `canPromoteInScene("1","activity")`；③ `raw_url` 重映射为微博 permalink 原链，sinaurl/sclick/jdc/jda/t.cn 中间链绝不落库；④ **`shop.sc.weibo.com/h5/sclick/index` 必须解 `url=` 参数判宿主**——实测反例 `Rv7XLhS4y` 的 sclick 内层包的是淘宝券而非京东；⑤ HTML 实体只单轮解码，共享 5s ingest 预算与每 permalink 候选/跳数上限。
- 生产只读 dry-run 全量：`posts=12388, matched=7291, resolved=1438, converted=1438, failed_convert=0, skip_taobao=158, skip_no_url=96, skip_sku=2`，独立 Validator 复核零写库 pass；v7 独立 Validator 5/5 变异证伪全红并逐字节恢复。
- 风险声明：免登录解析依赖蜘蛛 UA，微博随时可能收紧封禁；本口径不碰淘宝券结算权限缺口，也不改变页面上 permalink 原文直出的展示方式（推广行写入 `post_links` 供关联出口使用）。

### 181.3 共享 convertAffiliateLinks 的间接外溢：评论链必须显式隔离（7044c89）
- v7 Validator 提出、Reader r13 实证：`src/lib/comment-link-store.ts:186` 直接调 `convertAffiliateLinks` 且未注入 `weiboPost` deps，`0a284af` 后评论路径若遇 `weibo.com/<uid>/<bid>` 会走默认 SSR 抓取。生产 `comment_links` 精确匹配 4 行 pending（存量因 commentIds 过滤暂未触发，但新评论会突破既定「评论不动」范围）。
- 修复 `7044c899fd8dfbb8014fd06929d4c15415cdccf7`（仅 2 文件 +73/-0）：评论 opts 注入禁用型空 `weiboPost` resolver（零新增网络请求、零 permalink 推广行），同时新增测试锁定「普通正文 `convertAffiliateLinks` 仍保留微博 permalink 解析」，1361/1361，五路全绿；v9 独立 Validator ≥2 项变异证伪 pass。
- 旁证判例（评论商城链 `comment_links id=1802`）：Validator 仅凭普通 UA 首跳 302 到上游 `union-click.jd.com` 判「可转未补」block；独立仲裁跑完整三跳证明落地是 `item.jd.com/100318409217.html` → `scene2_required`（`JD_UNION_SCENE_ID=1` 既定不转），推翻 block、零写库。**判「可转」必须看完整落地分类，首跳 302 到联盟网关不代表有佣金额度。**

### 181.4 存量回填重复缺陷、白名单清理与并发幂等口径（09d11a1d）
- `7044c89` 首轮生产 `--apply` 新增 1486 行，但 v10 独立 Validator 抓出 **7 组重复 `(post_id, raw_url)`**（如 post 14403 的 `Mez8ciyC7` 落 id 1019320/1019321，target 物料不同）。根因：`keys` 每帖只计算一次，同帖正文重复出现同一 permalink（或同 bid 对应多个 active 落地）生成多条 plan 逐条 INSERT，超出 `convertedRawKeys` 的既有库查重覆盖。
- 修复 `09d11a1d0ac3b7541fd40b15b88855835ee66d05`（2 文件）：引入 `plannedKeys` 在生成计划与落库前按 `(post_id, stripTrackingParams(raw_url))` 去重并配回归测试/`--self-test`，本地 1363/1363、五路全绿；v13 独立 Validator 变异证伪 pass。
- 生产清理严格限定 7 个 id 白名单（1019321/1019351/1019421/1019446/1019454/1019471/1020384）+ `raw_url LIKE 'https://weibo.com/%' AND provider='jd'` 守卫，单事务 `changes===7` 否则回滚，删前完整 JSON 备份落盘。
- 清理后第一次幂等复验返回 `converted=1`（id=1021068，post 95242），独立核验系复验运行期间**在线并发新帖首次转链**而非旧数据重复写，但按「converted 必须为 0」机械口径仍被判 block。**经验：活站在线写入场景判幂等，不能只看单次 `converted==0` 绝对值，应同时核对 `dup_post_raw=0`、新增行 id 落在运行窗口且归属并发新帖；要取零增量证据就错峰再跑一次。**
- 终态纯幂等复验（锚点 `09d11a1d`，active `ciying-web-g|3001`，耗时 2m55s）：`{"mode":"apply","posts":12398,"matched":7291,"resolved":1478,"converted":0,"failed_resolve":1455,"failed_convert":0,"skip_sku":2,"skip_taobao":160,"skip_no_url":98,"skipped_already":1471,"busyRetries":0,"cacheHits":5424}`。终态只读 SQL：7 个已删 id 均不存在、`dup_post_raw_all=0`、`raw_url LIKE 'https://weibo.com/%' AND provider='jd'` 为 **1480 行且 1480/1480 指向 `union-click.jd.com`**、中间链/淘宝/SKU 误入全 0；`provider='pdd'` 10156 与 `id=1011336`（sha256 不变）未受影响，微博商城链口径独立，AUTOLINK 双开关保持 0/0，`/api/health=200`，抽查 `/go/1021068`、`/go/1020803` 均 302 到 `union-click.jd.com`。旧商城口径未覆盖残量（1248 主站 SKU `scene2_required`、320 上游失效/跨店）与 PDD autolink 的 `40009` 风控（duoId 限制未解除）维持原既定边界不变。

### 181.5 可迁移判据汇总
1. 「某类链接全局复查」先按域名/URL 正则枚举**全部形态与占比**再定处理口径，不能把子功能白名单（如 `shop.sc.weibo.com`）当成整个平台链接集合。
2. 向共享入口（`convertAffiliateLinks`）新增解析能力时，逐一排查所有调用方（正文 ingest / 回填 / 评论 `comment-link-store.ts`），不想波及的调用方显式注入空实现隔离，并用测试双向锁定。
3. 批量回填防重有三层且缺一不可：库内既有键查重（`convertedRawKeys`）、**单帖计划内去重（`plannedKeys` 按 `(post_id, 归一化 raw_url)`）**、DB 唯一约束或幂等复验；前两层缺失时第三层查不到本批次未提交计划。
4. 生产清理重复行只做精确主键白名单 + 业务谓词双守卫 + 单事务 changes 断言 + 删前备份；验证幂等时区分「存量重复写」与「运行窗口内在线并发新帖的正常首写」。
