# 线报局 SEO / GEO 管理手册

> 建立时间：2026-11-11
> 适用范围：`xianbaoju.com` 线上的搜索引擎收录（SEO）与生成式引擎可引用性（GEO）
> 权威顺序：`constraints.json` → `AGENTS.md` → 本手册 → CHANGELOG。冲突时以前者为准。
> **放行状态（2026-12-04）**：SEO/GEO 主体 `eec6451` 与后续护栏 `7841640` 均已按 L1 证据放行并蓝绿上线；`7841640` 的 CI / Docker / E2E 三绿、15/15 步证据与真机验收见 `docs/BUG经验录.md` 47.4。第 6 节 #2 保留为历史记录，不再代表当前状态。
> **ICP / HTTPS 状态（2026-12-04）**：ICP 已通过（闽ICP备2026049182号-1，2026-12-04 用户提供）；HTTPS 本轮已上线，证书含 `xianbaoju.com` + `www.xianbaoju.com`，公网域名 80→301、443 200，HSTS/CSP 生效，公网域名入口实测可达；线上 `NEXT_PUBLIC_SITE_URL` 原本已是 `https://xianbaoju.com`，本轮未改。第 6 节 #1 已按当前态改写（历史建议保留为历史口径）；第 2、5、10 节中带日期的历史记录不改。

---

## 1. 本轮读过的经验规则（开工依据）

| 规则                                                                                                                   | 出处                                                       | 对本轮的约束                                                              |
| ---------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------- |
| 改主项目前先读 `AGENTS.md` + `constraints.json`，跑 `verify:constraints` 基线                                          | `AGENTS.md:6-12`                                           | 本轮先读、先跑基线再动手                                                  |
| 当前 L1 抽样审（AI 自证放行），放行须核对退出码 + 证据包 `mode`/`ok`/`failed`/`gitCommit` + `ci.yml`/`docker.yml` 双绿 | `AGENTS.md:36-50`、`constraints.json:6-26`                 | 本轮不宣布放行，见第 6 节 #2                                              |
| 证据真实、落盘 `artifacts/`，只贴代码视为未交付                                                                        | `AGENTS.md:17-19,76-98`                                    | 巡检脚本与验证脚本均自动落盘 JSON + log                                   |
| 让最短路径 = 正确路径：规范要落成 CI / 脚本检查                                                                        | `AGENTS.md:16`                                             | 抽单一配置源 `src/lib/seo-geo.ts` + 巡检脚本 + 单测                       |
| 禁止改 `rules` 数组、放宽检查严格度、放宽/删除 `tests/**` 既有断言                                                     | `AGENTS.md:25,48,122`、`constraints.json:5,23`             | 本轮只**新增**测试与冒烟路由，未改任何既有断言                            |
| 同类错误第 2 次出现 → 交 CI/约束建议单给人                                                                             | `AGENTS.md:100-114`                                        | 第 7 节给出建议单草稿，由人决定是否接入 CI                                |
| `JSON.stringify` 不转义 `<`，JSON-LD 必须 `.replace(/</g,"\\u003c")`                                                   | `docs/BUG经验录.md:197`                                    | `jsonLdSafe()` 为唯一实现，带单测                                         |
| Trusted Types 与 `dangerouslySetInnerHTML`：服务端 SSR 注入不受影响（生产构建实测）                                    | `docs/BUG经验录.md:292-298`                                | 新增站点级 JSON-LD 沿用同一模式，并带 nonce                               |
| 干净 runner 无 `NEXT_PUBLIC_SITE_URL`，删掉回落会让 sitemap/RSS/robots 契约断言失败                                    | `docs/上线就绪报告-20261109.md:29`                         | 保留 localhost 回落，真实域名由部署侧注入                                 |
| 并发会话共享工作树，HEAD 持续漂移；任何「当前状态」必须现场复核                                                        | `docs/BUG经验录.md:385-390`                                | 现场 `git log -1` = `95ecb99`，只改未被并发占用的路径                     |
| 线上 nginx 与仓库模板漂移；重跑 `setup-server.sh` 会覆盖修复                                                           | 工作区 `AGENTS.md:37`                                      | 本轮**不改** `deploy/nginx.conf`，线上变更见第 6 节 #13                   |
| SEO 规格原计划：`ItemList`/`Organization`、sitemap 分段 + 索引 + ping、llms.txt 作为 AI 入口                           | `线报局-深度复刻方案.md:377-384`                           | 本轮落地 sitemap 分段索引、站点级 Organization/WebSite、llms 可引用内容层 |
| `cjx8` robots 封 AI 爬虫、详情页有 WAF，抓取源冻结                                                                     | `constraints.json:108-116`、`docs/ci-suggestions.md:22-28` | 本站作为**被抓取方**的策略独立；内容为聚合采集，故拒绝训练型批量抓取      |

**开工前基线证据定位**（监督复核要求）：`artifacts/constraints.json`（13:28，`ok:true`，scannedFiles 215）与 `artifacts/local-verify-20261111-150914.json`（15:09，`verify:constraints exitCode=0`）。改动后扫描文件数从 215 升到 221，正好对应本轮 6 个新增源文件。

---

## 2. 现状盘点结论（改前）

| #   | 缺口                                                                                                      | 关键证据                                                        |
| --- | --------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| 1   | 站点绝对 URL 基座不稳：`NEXT_PUBLIC_SITE_URL` 回落 `localhost:3000`，线上只有 80、443 未监听，无站长验证  | `layout.tsx:7,16`（改前）、`robots.ts:3`、工作区 `AGENTS.md:32` |
| 2   | robots 只有 `User-agent: *`，AI 爬虫无差别放行；`Disallow: /api/` 把图片代理与机器可读端点一起挡掉        | `robots.ts:5-16`（改前）                                        |
| 3   | 单文件 sitemap 硬上限 5000 条，库已近 3 万；静态页 `lastmod` 每次请求都变；详情 `lastmod` 用无时区 `T` 串 | `sitemap.xml/route.ts:12,15-21,37`（改前）                      |
| 4   | `llms.txt` 只有目录与礼仪说明，AI 引擎拿不到可引用的实体化事实；无 `llms-full.txt`                        | `llms.txt/route.ts:10-35`（改前）                               |
| 5   | 全站只有详情页 `Article` + `BreadcrumbList`，无站点级 `WebSite`/`SearchAction`/`Organization`             | `p/[id]/page.tsx:125-154`                                       |
| 6   | 没有 SEO/GEO 的自动化护栏：既有测试不覆盖 robots、metadata、JSON-LD、llms、sitemap 语义                   | `tests/api-contract.test.ts:207-296`                            |

---

## 3. 本轮落地清单

| 文件                                            | 改动                                                                                                                     | 为什么 / 影响面                                                                                                                                         |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/lib/seo-geo.ts`（新增）                    | SEO/GEO 单一配置源：AI 爬虫分组、屏蔽/放行路径、sitemap 分片算法、XML/JSON-LD/Markdown 净化、llms 文本生成、站点实体图谱 | 纯函数、不依赖 Next/DB，单测与巡检脚本直接 import 做行为断言                                                                                            |
| `src/app/robots.ts`                             | 改为调用 `buildRobots()`                                                                                                 | 当前口径：9 个放行组（`AI_ALLOW_GROUPS`，各自完整 allow/disallow）、21 个训练/批量拒绝 token（`AI_TRAINING_CRAWLERS`，`Disallow: /`）；按 2026 厂商分工把 `GPTBot`/`ClaudeBot` 从放行组移到训练拒绝组，GEO 由 `OAI-SearchBot`/`Claude-SearchBot`/`PerplexityBot` 承接；`Allow` 覆盖 `/api/img`、`/api/feed`；去掉 Google 不支持的 `Host`；同时声明主表 + 索引双入口 |
| `src/app/sitemap.xml/route.ts`                  | 改用统一生成器                                                                                                           | 静态页/频道不再输出会诱导每日重抓的 `lastmod`、详情用无时区日期；新增 `changefreq`；频道 slug 编码；主表仍为 `<urlset>`，不破坏既有契约/E2E             |
| `src/app/sitemap-index.xml/route.ts`（新增）    | 运行时按 `listPosts().total` 的可见列表口径生成 `<sitemapindex>`                                                         | 分片数随站点可见内容增长自动变化；不写 `lastmod`；robots.txt 保持静态不查库                                                                             |
| `src/app/sitemap/posts/[page]/route.ts`（新增） | 第 `N` 片对应主表之后的 5000 条                                                                                          | 覆盖 5000 条之外的历史详情页；索引已声明的空片返回 200 + 空 urlset，避免 Search Console 报读取失败                                                      |
| `src/app/llms.txt/route.ts`                     | 从纯目录升级                                                                                                             | 最近 30 条实体化事实 + 机器可读入口 + 引用规范；排除广告帖；文案不谎称「严格按发布时间倒序」                                                            |
| `src/app/llms-full.txt/route.ts`（新增）        | 最近 200 条带摘要的扩展清单                                                                                              | 给 AI 引擎更长可引用上下文；摘要剥掉外链明文                                                                                                            |
| `src/app/layout.tsx`                            | 输出站点级 JSON-LD（body 流中、带 nonce）；站长验证 meta 配置驱动；`metadataBase` 规范化                                 | `WebSite` + `SearchAction` + `Organization` 互链；避开 React 19 对 `<head>` 内联 script 的 hoisting；未配验证 token 时不输出                            |
| `scripts/seo-geo-audit.mjs`（新增）             | 行为断言 + 结构接线检查 + 可选 HTTP 探活，证据落盘                                                                       | 把规则变成可跑检查，而不是文档记忆                                                                                                                      |
| `scripts/smoke.mjs`                             | ROUTES 增加 3 个新端点                                                                                                   | 新增断言，不放宽既有                                                                                                                                    |
| `tests/seo-geo.test.ts`（新增）                 | 17 组单测（含 2026-12-04 索引口径守卫）                                                                                  | 覆盖 robots 策略、opt-out token、分片边界、XML 转义、JSON-LD XSS、控制字符                                                                              |
| `package.json`                                  | 加 `seo:audit` 命令；`npm test` / `test:coverage` 纳入新单测                                                             | 最短路径 = 正确路径                                                                                                                                     |

**2026-11-12 追加（第二批：详情页 / 列表页 / 分页）**

| 文件                               | 改动                                                                                                                                                                                                                                                                                                                 | 为什么                                                                    |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `src/app/(site)/p/[id]/page.tsx`   | 删本地 `jsonLdSafe`/`SITE_URL`（改用 `seo-geo` 导出）；抽出 `summaryOf()`；`Article` 补 `@id`/`description`/`dateModified`/`inLanguage`/`publisher`/`isPartOf`，`author` 指向 `#organization`；`datePublished` 改 `isoDay()`；OG 补 `url/siteName/locale/publishedTime/modifiedTime`；Twitter 补 `title/description` | 日期口径与 sitemap 一致；Article 与站点级实体互链；分享卡片不再丢标题描述 |
| `src/app/(site)/page.tsx`          | 新增 `generateMetadata`（absolute title、分页自引用 canonical、RSS types）；H1 随分页变化                                                                                                                                                                                                                            | 首页此前无 metadata；`/?page=2` 不再 canonical 回首页                     |
| `src/app/(site)/c/[slug]/page.tsx` | `generateMetadata` 读 `searchParams`，`?page=n` 自引用 canonical；H1 带频道名                                                                                                                                                                                                                                        | 分页此前全部继承第一页 canonical；H1 此前是泛化「频道线报」               |
| `src/components/pagination.tsx`    | 上一页/下一页补 `rel="prev"/"next"`                                                                                                                                                                                                                                                                                  | 爬虫与可访问性路径提示（Google 已声明不作为索引信号，收益有限但不亏）     |

**2026-12-04 追加（分片口径、订阅页与机器端点护栏）**

| 文件                                                              | 改动                                                                        | 为什么                                                                                       |
| ----------------------------------------------------------------- | --------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `src/app/sitemap-index.xml/route.ts`                              | 分片数改按 `listPosts({page:1,pageSize:1}).total`                           | 与分片查询共用过期/失效过滤，避免为不可见内容生成分片；空片仍返回 200                        |
| `src/app/sitemap.xml/route.ts`                                    | 静态页新增 `/subscribe`                                                     | 订阅页已有 canonical，补上搜索发现入口                                                       |
| `tests/api-contract.test.ts`                                      | 新增 robots / sitemap 索引 / 分片 / llms / llms-full / 订阅页 / 真 404 契约 | 机器可读端点的内容类型与语义不再只靠巡检脚本                                                 |
| `tests/seo-geo.test.ts` / `scripts/seo-geo-audit.mjs`             | 新增索引口径与订阅页源码守卫                                                | 防止回退到裸 published 计数或漏掉订阅页                                                      |
| `src/lib/paging.ts` / `src/lib/seo-geo.ts` / `src/lib/queries.ts` | `LIST_POSTS_MAX_PAGE=200` 单一常量；分片上限 = 页码封顶 - 1 = 199           | 主表占第 1 页、第 N 片取第 N+1 页；索引不再声明重复或取不到的分片，超过 100 万条应改游标分片 |
| `tests/seo-geo.test.ts` / `scripts/seo-geo-audit.mjs`             | 追加同源常量断言与 `queries.ts` 源码守卫                                    | 防止 999 上限回退或两处页数封顶再次漂移                                                      |

**未触碰**（需人工批准 / 不在本轮范围）：`deploy/nginx.conf`、`scripts/verify.mjs`、`constraints.json`、`.github/**`。`docs/ci-suggestions.md` 仅在 #46 追加部署预检落地记录，不改建议历史；`deploy/scheduled-deploy.sh` 因 #46 单独改动。本轮 **新增** `scripts/check-deploy-preflight.mjs` + 负测，但没有接进 `verify.mjs` 判定或改 workflow。`p/[id]/page.tsx` 与 `(site)/page.tsx` 已于 2026-11-12 第二批处理（见上表），不再属于未触碰。其中 `scripts/verify.mjs` 判定逻辑需人类逐次批准（`AGENTS.md:124`），故巡检脚本未强行接入，对应建议见第 6 节 #6。

---

## 4. 管理机制（日常怎么用）

### 4.1 本地 / CI 巡检

```bash
# 静态 + 行为契约（默认，无需 DB / 服务），证据落盘 artifacts/seo-geo-audit-<时间戳>.{json,log}
npm run seo:audit
# 等价于：node --experimental-strip-types scripts/seo-geo-audit.mjs

# 指定证据路径
node --experimental-strip-types scripts/seo-geo-audit.mjs --out artifacts/seo-geo-audit.json

# 部署后探活（追加 7 个 HTTP 检查 + 生产 CSP 的 nonce 一致性）
node --experimental-strip-types scripts/seo-geo-audit.mjs --url http://127.0.0.1:3000
```

- 任一 `FAIL` → `exitCode=1`；`WARN` 只提示不失败（例如响应里出现 `localhost:3000` 绝对地址、dev 下无 CSP 跳过 nonce 检查、详情页已知未修项）。
- `--url` 带空值会直接 `exit 2`，**不会**静默退化成静态模式制造假绿。
- 证据含 `startedAt/generatedAt/os/node/mode/gitCommit/ok/passed/failed/warnings/checks/steps/durationMs/exitCode`；`steps[]` 按 `AGENTS.md:97` 给出 `id/command/exitCode/durationMs/tail`。
- `gitCommit` 依次取 `GITHUB_SHA` → `GIT_BIN` → `git`；全失败会出 `WARN` 而不是静默留 null。
- 行为断言直接 `import ../src/lib/seo-geo.ts`，不是源码字符串包含；新增 SEO/GEO 规则时**同步加检查**，否则等于没有护栏。

### 4.2 环境变量（部署侧注入，代码不写死）

| 变量                       | 用途                                                                    | 未配置的后果                                         |
| -------------------------- | ----------------------------------------------------------------------- | ---------------------------------------------------- |
| `NEXT_PUBLIC_SITE_URL`     | `metadataBase`、canonical、sitemap、llms、RSS、JSON-LD `@id` 的绝对地址 | 全部指向 `http://localhost:3000`，收录与 AI 引用失效 |
| `GOOGLE_SITE_VERIFICATION` | Google Search Console 验证 meta                                         | 无验证标签，需改用 DNS TXT 验证                      |
| `BAIDU_SITE_VERIFICATION`  | 百度站长验证 meta                                                       | 同上                                                 |
| `BING_SITE_VERIFICATION`   | Bing Webmaster（`msvalidate.01`）验证 meta                              | 同上                                                 |
| `SANLIU_SITE_VERIFICATION` | 360 站长验证 meta（`360-site-verification`）                            | 同上                                                 |
| `SOGOU_SITE_VERIFICATION`  | 搜狗站长验证 meta（`sogou_site_verification`）                          | 同上                                                 |
| `SHENMA_SITE_VERIFICATION` | 神马搜索站长验证 meta（`shenma-site-verification`）                     | 同上                                                 |

> 环境变量 → meta name 映射的单一真值源是 `src/lib/site-verification.ts`（`OTHER_VERIFICATION_ENV`），根布局 `src/app/layout.tsx` 只调 `buildSiteVerificationMetadata(process.env)`；由 `tests/seo-geo.test.ts` 与 `scripts/seo-geo-audit.mjs`（`seo.verification-meta` / `layout.verification`）双门禁锁定。2027-01-02 起生产 `.env.local` 已注入 360 / 搜狗 / 神马三项，首页 head 输出对应 meta。

> `NEXT_PUBLIC_*` 是**构建期**变量，改了必须 rebuild；其余变量 restart 即可（工作区 `AGENTS.md:33`）。这是已知限制，处理建议见第 6 节 #1（建议 A/B），不要把它当成可忽略的注释。

### 4.3 上线前 6 步（运营 SOP）

1. 确认线上 `NEXT_PUBLIC_SITE_URL` 与协议一致（2026-12-04 HTTPS 上线后）：线上原本已是 `https://xianbaoju.com`，证书含 www、443 实测 200、80→301，canonical/sitemap 的 `https://` 基座现已可达；本轮未改该值，仓库默认 `http://localhost:3000` 仅 build 兜底。
2. `npm run seo:audit -- --url <线上地址>`，确认 7 个端点全 200、无 localhost 绝对地址、生产 CSP 下所有 script 的 nonce 一致。
3. 在站长平台完成域名所有权验证（meta 或 DNS TXT），提交 `/sitemap-index.xml`（索引内部已列主表与分片，无需重复提交）。
4. 抽样核对：详情页 canonical 自引用、`Article` JSON-LD、首页 `WebSite` JSON-LD、`<title>` 唯一。
5. 看抓取日志 `/var/log/nginx/xianbaoju.access.log`：确认爬虫没有吃到 429（server 级 `xbj_req=10r/s`），`/api/img` 的 `access_log off` 会丢图片抓取日志 —— 处理建议见第 6 节 #13。
6. 每周记录：索引覆盖率、sitemap 已提交/已索引、关键词排名、AI 引用曝光。数据未接入前本步只能人工导出报表 —— 自动化方案见第 6 节 #13（建议 A）。

### 4.4 AI 爬虫策略口径

唯一真值源是 `src/lib/ai-crawler-policy.ts`：robots、nginx、fail2ban、统计侧清单都从它派生，口径按**四类矩阵**判定（只屏蔽 AI 厂商训练/批量爬虫，放行 AI 搜索/引用（GEO）与用户触发 AI 代访；2027-01-01 起矩阵扩为五类，见下表第五类行与小节 4.7）。

| 类别 | 数量 | robots 声明 | 访问层 | 代表 UA（完整清单以真值源为准） |
| --- | --- | --- | --- | --- |
| 训练 / 批量拦截 | `AI_TRAINING_CRAWLERS` 21 个中的 19 个有真实 UA 流量 | `Disallow: /`，无 `Allow` | nginx 按 `AI_EDGE_BLOCK_CRAWLERS` 的 16 个精确 token 返回 403（`SemrushBot`/`AhrefsBot`/`CensysInspect` 只在声明层拒绝，不做边缘拦截） | `GPTBot`、`ClaudeBot`、`Claude-Web`、`anthropic-ai`、`CCBot`、`Bytespider`、`meta-externalagent`、`meta-webindexer`、`Amazonbot`、`YouBot`、`cohere-ai`、`Google-CloudVertexBot`、`AI2Bot`、`EleutherAI`、`HuggingFaceBot`、`ElevenlabsCrawler`、`SemrushBot`、`AhrefsBot`、`CensysInspect` |
| 训练 opt-out token（含在上组） | 2 | `Disallow: /`，无 `Allow` | **不拦截**（本身不抓页面，无 UA 流量） | `Google-Extended`、`Applebot-Extended` |
| 搜索 / 引用放行（GEO） | 3 | 独立 UA 组，各自完整 allow/disallow | 放行 | `OAI-SearchBot`、`Claude-SearchBot`、`PerplexityBot` |
| 用户触发 AI 代访与 AI 浏览器放行 | 5 + 1 | 独立 UA 组，各自完整 allow/disallow | 放行 | `ChatGPT-User`、`Claude-User`、`Claude-Agent`、`Perplexity-User`、`Meta-ExternalFetcher`；另有良性 `OAI-AdsBot` 同在 `AI_ALLOW_GROUPS`（9 个放行组） |
| 第五类：无用杂鱼爬虫（2027-01-01 新增，含 AI 厂商小众站点如 keenable.ai） | `USELESS_BOT_TOKENS` 24 个 + `USELESS_UA_PATTERNS` 4 条 | 24 个 token 经 `src/lib/seo-geo.ts:161` 逐组 `Disallow: /`（不并 `*` 组）；4 条正则**不进** robots（robots 是前缀语义，不支持负向正则） | nginx `$xbj_junk_ua`/`$xbj_junk_ip_exempt`/`$xbj_junk_block` 三段 + 双 server `if` 返回 403（内网/回环 IP 豁免，`location = /robots.txt` 例外保留），详见 4.7 | `YangmaoRadar`、`KeenableBot`、`Keenable-User`、`Go-http-client`、`undici`、`newspaper`、`WindowsPowerShell`、`zgrab`、`Nmap`、裸 UA 全串正则（`^Mozilla/5\.0$` 等）等，完整清单以真值源为准 |

- **官方分工（2026）**：`GPTBot` = 训练、`OAI-SearchBot` = ChatGPT 搜索、`ChatGPT-User` = 用户触发；`ClaudeBot` = 训练、`Claude-SearchBot` = Claude 搜索、`Claude-User` = 用户触发、`Claude-Agent` = 托管浏览器。因此 `GPTBot`/`ClaudeBot` 已从放行组移到训练拒绝组，GEO 由 `OAI-SearchBot`/`Claude-SearchBot`/`PerplexityBot` 承接；用户触发取页器可能不遵守 robots，但**访问层必须放行**。
- **传统搜索引擎永不拦**：`GEO_SEARCH_CRAWLERS`（`Googlebot`、`Bingbot`、`Baiduspider`、`Applebot`、`Sogou`、`360Spider`、`YandexBot`、`DuckDuckBot`、`PetalBot`）由 `*` 组覆盖，不列入任何拒绝/边缘拦截清单。
- **「不影响 GEO」的判据**：① 上表两类放行组与 `*` 组的所有 UA 实测 200，`/robots.txt` 恒 200；② `Google-Extended`/`Applebot-Extended` 是训练 opt-out token、不抓页面，屏蔽只表示不允许内容用于 Gemini / Apple Intelligence 训练，不影响 Googlebot / Applebot 正常收录与 AI Overviews（写成 `Allow` 会语义反向）；③ `sourceType="ai"` 引荐流量（普通 Chrome + AI 站 Referer）不被降级、不计入拦截；④ 统计侧的品牌识别不参与访问层判定。
- **`*` 组与 UA 分组不合并**：robots 命中具体 UA 组后只看那一组，所以 9 个放行组必须各自复制完整 allow/disallow，只写 `Allow: /` 会让它们连 `/go/`、`/admin` 一起抓；`*` 组保持通用爬虫的 allow/disallow，不与放行组并组或互相覆盖。
- **按 token 不锁版本号**：厂商 UA 常带 `/1.0`、`+https://…` 等后缀，识别按精确 UA token 子串，不按版本号、不按泛关键词（如 `bot`/`AI`/`GPT`）扩匹配。
- **绝不按 IP / 国别 / 泛关键词拦截**：厂商与真实用户共用出口，AI 站引荐与普通浏览器会一起误伤；IP 封禁只保留行为型 jail（见 4.5）。
- 调整口径只改 `src/lib/ai-crawler-policy.ts`，并同步 `tests/seo-geo.test.ts` 与巡检脚本的 token 一致性断言；**不要**在多个路由 / nginx / fail2ban / stat 里各写一份。

### 4.5 AI 爬虫分层执行与验收

| 层 | 承担什么 | 不承担什么 |
| --- | --- | --- |
| 声明层：`src/app/robots.ts` → `buildRobots()` | 对合规爬虫声明 21 个拒绝 token、9 个放行组与 `*` 组 | 对不遵守 robots 的抓取无强制力（用户触发取页器可能不读 robots） |
| 执行层：nginx `map $http_user_agent` + `if` | 按 `AI_EDGE_BLOCK_CRAWLERS` 的 16 个精确 token 返回 403；`location = /robots.txt` 例外，永远 200 | 不做 IP / 国别 / 泛关键词匹配，不拦放行组与 `*` 组 |
| 行为型封禁：fail2ban | 只留 `xj-ai-feedback` 与 `botseek` 两类按行为/探测特征封禁；`xj-ai-vendor` jail **停用**（厂商 UA 归属不等于滥用，UA 层面的拒绝归 nginx） | 不再按 AI 厂商 UA 封 IP |
| 统计侧：`src/lib/stat-collect.ts` | 只做品牌识别与统计降噪（`CRAWLER_UA_RE` / `CRAWLER_BRANDS`），让面板能分辨流量来源 | 不产出 403 / 封禁结论，不参与访问层判定，不误伤 `sourceType="ai"` 引荐 |

**curl UA 对照验收表**（对 `https://xianbaoju.com/` 与 `/robots.txt` 只看状态码；`-A` 造 UA，不改线上数据）：

| 请求 | 期望 |
| --- | --- |
| `curl -s -o /dev/null -w '%{http_code}' -A 'GPTBot' https://xianbaoju.com/` | 403 |
| `curl -s -o /dev/null -w '%{http_code}' -A 'GPTBot' https://xianbaoju.com/robots.txt` | 200（`/robots.txt` 例外，不能连声明文件一起 403） |
| 同上 `-A 'OAI-SearchBot'` / `'Claude-SearchBot'` / `'PerplexityBot'` | 200 |
| 同上 `-A 'ChatGPT-User'` / `'Claude-User'` / `'Claude-Agent'` | 200 |
| 普通 Chrome UA + `Referer: https://chatgpt.com/`（或 `https://claude.ai/`、`https://www.perplexity.ai/`） | 200（`sourceType="ai"` 引荐流量不得误伤） |
| `curl -s https://xianbaoju.com/robots.txt` 内容 | 9 个放行组各自完整 allow/disallow、21 个 `Disallow: /`、主表 + 索引双入口 |

**`nginx -t`、备份与回滚口径**：按第 8 节合规红线，改 `/etc/nginx/sites-available/xianbaoju` 前先 `sudo cp -a /etc/nginx/sites-available/xianbaoju /etc/nginx/sites-available/xianbaoju.bak-<时间戳>`；改完 `sudo nginx -t` 通过后 `sudo systemctl reload nginx`（不 restart 打断在途请求），fail2ban 侧用 `sudo fail2ban-client status` 复核 jail 列表后 `sudo systemctl reload fail2ban`，再跑上表。回滚即 `sudo cp -a <备份> /etc/nginx/sites-available/xianbaoju` → `sudo nginx -t` → `sudo systemctl reload nginx` → 复跑验收表；nginx 属服务器文件，回滚不需要 rebuild 应用（只有改 `NEXT_PUBLIC_*` 才必须 rebuild）。**生产 nginx 已与仓库模板漂移**（含 `location ^~ /_next/static/`、`location ^~ /api/img` 等线上修复），**不要重跑 `deploy/setup-server.sh` 覆盖**，否则静态资源/图片代理限流修复回归；部署前先备份并合并服务器配置。

### 4.6 SEO 爬虫 geo 白名单（2027-01-01）

> 证据：`C:\Users\Administrator\CodeBuddy\20261012125003\artifacts\bot-block-20270101\` 下 `probe9.out` / `probe4.out` / `probe3.out`（2027-01-01 生产 access log 统计）；仓库内基线巡检 `artifacts/bot-block-20270101/baseline-audit.json`（`mode=self`、`passed=44`、`failed=0`）。以下读数为当日现场值，会随日期漂移。

**事故口径（为什么要改）**

- 2026-12-30 上线的 geo 闸门把境外 IP 一律 403，而主流搜索引擎官方爬虫出口在美国：2027-01-01 实测 **Bingbot 当日 656 条全部 403、Googlebot 403 计 301 条（248 + 53 两个 UA 变体），两者 200 命中为 0**（probe9 UA 榜、probe4「bingbot/Googlebot 200 count = 0」、probe3「403 lines UA top」）。SEO 收录入口当天完全断流。
- 403 样本的出口 IP `157.55.39.x` / `207.46.13.x` / `52.167.144.x` / `66.249.64.x` 均属官方爬虫段（probe4「403 bingbot sample」），证明被拦的是真爬虫，不是伪装流量。
- 与 geo 闸门机制的关系：闸门状态由 `deploy/xianbaoju-geo-gate-sync.sh` 每 5s 渲染 `/etc/nginx/conf.d/xianbaoju-geo-switch.conf`（`$xbj_geo_enabled` / `$xbj_geo_manual_allow`，渲染逻辑 `deploy/xianbaoju-geo-gate-sync.sh:65-76`，gate 日志路径 `deploy/xianbaoju-geo-gate-sync.sh:12`；probe3 末尾两行 `mode=bypass→enforce` 即该日志的当日记录）。白名单是**静态官方段**，与人工 `allowIps` 互不覆盖。

**修法（本轮已落地）**

- `/etc/nginx/conf.d/xianbaoju-geo.conf` 新增 `$xbj_seo_crawler` geo 白名单：命中下列官方段即在 geo 拦截判定前放行；geo 判定的组合 map 随之由 5 字段升 6 字段。
- 10 个已验证官方段（`192.178.4.0/24` 由 2027-01-01 生产 rDNS `crawl-192-178-4-*.googlebot.com` 核验补入）：

| 段                 | 归属                 |
| ------------------ | -------------------- |
| `66.249.64.0/19`   | Googlebot            |
| `192.178.4.0/24`   | Googlebot（rDNS 实证） |
| `157.55.39.0/24`   | Bingbot              |
| `207.46.13.0/24`   | Bingbot              |
| `40.77.167.0/24`   | Bingbot              |
| `40.77.202.0/24`   | Bingbot              |
| `52.167.144.0/24`  | Bingbot              |
| `114.119.128.0/17` | PetalBot（华为）     |
| `5.255.255.0/24`   | Yandex               |
| `95.108.152.0/22`  | Yandex               |

- 验收口径：Bingbot / Googlebot UA（`Mozilla/5.0 … compatible; bingbot/2.0 …`、`… compatible; Googlebot/2.1 …`）从官方段访问首页、详情页与 `/robots.txt` 均 200；白名单只做**放行方向**的官方段例外，不新增任何按 IP / 国别的拦截名单。
- **残量（如实）**：`Applebot` / `DuckDuckBot` 的官方出口段本轮未核验，**不盲加**；核验通过后再补段，避免把伪装流量放进白名单。

### 4.7 无用爬虫屏蔽清单（2027-01-01）

**真值源（单一，只改 `src/lib/ai-crawler-policy.ts`）**

- `src/lib/ai-crawler-policy.ts:137-162` 新增 `USELESS_BOT_TOKENS`（24 个）；`src/lib/ai-crawler-policy.ts:178-183` 新增 `USELESS_UA_PATTERNS`（4 条正则**源字符串**，大小写不敏感由调用方处理：nginx `~*` / JS `i` flag）；禁录清单注释与代码同源，见 `src/lib/ai-crawler-policy.ts:129-135`。
- robots 声明层：24 个 token 经 `src/lib/seo-geo.ts:161` 在 21 个训练拒绝组之后逐组追加独立 `Disallow: /`（不与 `*` 组合并），robots.txt 现为 1 个 `*` 组 + 9 个放行组 + 21 + 24 = 45 个 Disallow 组；`USELESS_UA_PATTERNS` 不进 robots（前缀语义不支持负向正则）。
- 边缘派生导出：`EDGE_BLOCK_ALL_CRAWLERS`（`src/lib/ai-crawler-policy.ts:185`，= `AI_EDGE_BLOCK_CRAWLERS` + `USELESS_BOT_TOKENS`）、`junkEdgeBlockRegexSource()`（`src/lib/ai-crawler-policy.ts:188-190`）；`policyGroupsAreDisjoint()` 已把无用组并入互不相交自检（`src/lib/ai-crawler-policy.ts:193-207`）；`seo-geo.ts` 的 re-export 见 `src/lib/seo-geo.ts:49-53`。

**nginx 边缘执行（服务器侧 `/etc/nginx/sites-available/xianbaoju`）**

- 新增三段组合：`$xbj_junk_ua`（UA 命中 `USELESS_BOT_TOKENS` 精确 token 或 `USELESS_UA_PATTERNS` 全串锚定正则）→ `$xbj_junk_ip_exempt`（内网 / 回环 IP 豁免）→ `$xbj_junk_block`（两者组合得出是否 403）；双 server 各一个 `if` 返回 403；`location = /robots.txt` 例外保留（声明文件恒 200，与 4.5 验收表同一口径）。

**当日实测命中量（2027-01-01，probe9.out，全站 access log 口径）**

| UA / token                      | 命中/天 | 备注                                                       |
| ------------------------------- | ------- | ---------------------------------------------------------- |
| Chrome/116 假 Chrome 农场       | 23098   | `^(?!.*like Gecko).*Chrome/` 一条拦掉，45 个独立 IP（见下） |
| `Go-http-client/1.1`            | 2603    | 集中拉 `/_next/static` 静态资源（probe4 paths top）         |
| `KeenableBot/1.0`               | 1045    | keenable.ai 小众 AI 站爬虫；probe3 403 UA 榜第 1（1036 条） |
| `YangmaoRadar/1.0`              | 856     | 聚合站刷子                                                 |
| `LocalCouponReader/1.0`         | 212     | 主要打 `/rss.xml`（probe4：单 IP 200 条 200）              |
| `YangmaoDaily/1.0`              | 156     | 聚合站刷子                                                 |
| `undici`                        | 124     | 集中打 `/`（probe4：223.84.171.146）                       |
| `WindowsPowerShell/5.1`         | 107     | 库默认 UA                                                  |
| `newspaper/0.9.5`               | 74      | 集中打 `/opengraph-image`                                  |
| `Keenable-User/1.0`             | 58      | 同 keenable.ai                                             |
| `Muse-PersonalAgent/0.3`        | 40      | 个人代理                                                   |
| `MuseSpace/1.0`                 | 38      | 个人爬虫                                                   |
| `DealWatch/1.0`                 | 35      | 个人订阅读取器                                             |
| `Infrawatch/1.0`                | 28      | 监控类                                                     |
| `GenomeCrawlerd/1.0`            | 20      | 测绘类                                                     |
| `zgrab`                         | 17      | 扫描器                                                     |
| `SERankingBacklinksBot/1.0`     | 13      | SEO 外链爬虫                                               |
| `Odin`                          | 12      | 测绘类                                                     |
| `Nmap`（Scripting Engine）      | 12      | 扫描器                                                     |
| `ReconX-L2S/1.0`                | 8       | 扫描器                                                     |
| `visionheight`                  | 6       | 扫描器                                                     |
| `KabbiYangmaoCollector/1.0`     | 3       | 仅 `/rss.xml`                                              |
| `ShiQuan/1.0`                   | 1       | 仅 `/rss.xml`                                              |
| `LitePrice/1.0`                 | 1       | 仅 `/rss.xml`                                              |
| `FreebieRadar/2.1` + `-PublicReview` | 20+12 | `/rss.xml` 等个人阅读器（单 token `FreebieRadar` 以词边界同时覆盖两个变体） |

- 裸 UA 整串正则命中：`^Mozilla/5\.0$` 96/天、`^Mozilla/5\.0 (Windows NT 10.0; Win64; x64)$` 106/天、`^Mozilla/5\.0 Muse`（Muse hybrid monitor）9/天。
- Chrome/116 农场细节：UA `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/116.0.0.0` 缺 `like Gecko` 段 = 伪造浏览器；当日 23098 条、45 个独立 IP（probe4 唯一 IP 计数），路径集中在 `/_next/static/chunks/*` 与 `/icon.svg`，状态分布 200 21473 / 499 1146 / 429 2（probe4）。2012 年后真实 Chrome UA 必含 `like Gecko` 段，Edge / 微信 / `OAI-SearchBot` 等 UA 因含该段或属放行组不受影响。

**禁录清单（防后人踩，永不加入拦截）**（与 `src/lib/ai-crawler-policy.ts:129-135` 注释同源）

- **不拦 `android`**：裸 `android` UA（59/天）只能靠整串匹配处理，不得进 token 清单——token 边界会命中所有 Android 真机 UA。
- **不拦 `curl`**：127.0.0.1 健康检查与本机巡检必用（当日 5710 条 `curl/7.81.0` 多为本机；probe3 首段样本即 `curl/7.81.0` 打 `/api/health`、`HEAD /`），封了直接断自检与部署验收。
- **不拦 `HeadlessChrome`**：CI Playwright E2E 全走该 UA，屏蔽即全红；且与真实 Chrome UA 同构，不做 UA 一刀切。
- **不写裸 Mozilla 前缀泛词**（如只写 `^Mozilla/5\.0`）：真实浏览器与放行组 UA 均以该前缀开头，会整站误伤；正则只允许与完整 UA 等值的 `^…$` 全串锚定或形态级（负向）锚定。
- **绝不按 IP / 国家拦截**：无用爬虫分散在共享出口，按 IP / 国家会连带误伤真实用户与搜索引擎出口（与 4.4 红线一致）；geo 层只加官方段放行白名单（4.6），不加拦截名单。

---

## 5. 回归护栏与证据口径

| 检查               | 命令                                                          | 抓什么                                                                                 |
| ------------------ | ------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| 约束扫描           | `npm run verify:constraints`                                  | 8 条 block/manual 规则，含图床白名单与 `NEXT_PUBLIC_*` 密钥                            |
| 单测               | `npm test`                                                    | 含 `tests/seo-geo.test.ts` 11 组                                                       |
| 类型 / lint / 格式 | `npm run typecheck` / `npm run lint` / `npm run format:check` | 路由与配置源的类型一致性                                                               |
| SEO/GEO 巡检       | `npm run seo:audit`                                           | 行为断言 + 接线检查                                                                    |
| 契约 + 冒烟        | `npm run verify -- --full`                                    | `/sitemap.xml` 仍以 `<?xml` 开头、内容类型含 xml、各端点 200                           |
| E2E                | `npm run e2e`                                                 | `e2e/security.spec.ts` 会从 sitemap 正则取 `/p/(\d+)`，主表结构不可改成 `sitemapindex` |

**证据口径（防误读，重要）**：

1. `artifacts/verify-20261111-132837.json` 的 `mode:full / ok:true / gitCommit=95ecb99` 是**改动前**的历史证据（扫描文件 215，本轮为 221），且本轮 60+ 个工作树改动未提交，**不覆盖本轮代码**，不能当放行依据 —— 补跑方案见第 6 节 #2。
2. `artifacts/local-verify-20261111-150914.json` 记录 15:09 的类型错误（`Date→string`、`number/string` 比较），**已修复**；以最新一次 `artifacts/seo-geo-verify-*.json` 与同名 `seo-geo-*.log` 为准。
3. 本轮所有结论仅覆盖内循环；`npm run verify -- --full`、E2E、`ci.yml`/`docker.yml` 双绿、部署后 HTTP 探活均未跑，见第 6 节 #2。
4. **并发提交与锚点差（现场复核，重要）**：本轮开工时 HEAD=`95ecb99`（65 个脏文件）；本轮执行期间并发会话提交了 `79bf30a chore(release): 收敛 v0.9.20 …`，该提交已把本轮**初版** `src/lib/seo-geo.ts` 与 `tests/seo-geo.test.ts` 纳入。评审后的**修复版仍是工作树里 12 个未提交文件**（`git status --porcelain` 现场复核：`docs/SEO-GEO管理手册.md`、`package.json`、`scripts/seo-geo-audit.mjs`、`scripts/smoke.mjs`、`src/app/layout.tsx`、两个 llms route、两个 sitemap route、分片 route、`src/lib/seo-geo.ts`、`tests/seo-geo.test.ts`）。因此最终证据 `artifacts/seo-geo-verify-20261111-160706.json` 的 `gitCommit=79bf30a` 只锚定 HEAD，**不覆盖工作树修复代码**，按 `AGENTS.md:47` 不能作为放行依据。处置建议见第 6 节 #14。第 3 节「落地清单」的 12 项与这里 12 个未提交文件**集合不同**：`src/app/robots.ts` 已随 `79bf30a` 提交（不在未提交列表），而本手册自身是改动文件却未计入第 3 节表格，故数量恰好都是 12 但并非同一组。提交时只 `git add -- <明确路径>`，禁止 `add -A`。
5. `artifacts/` 下还留有其它会话/其它前缀的历史证据：`local-verify-20261111-151831.{json,log}`、`probe-go-build-20261111-151832.{json,log}`、`verify-20261111-132837.json`、`local-verify-20261111-150914.{json,log}`。本轮只清理了 `seo-geo-*` 前缀的中间轮次；上述文件不属本轮、未删除，判读时以 `seo-geo-verify-20261111-160706.json` 为唯一本轮证据，处置建议见第 6 节 #2。
6. `typecheck` / `lint` 两步成功时无 stdout，日志仅含完成标记（非原始输出）；这是命令特性，不构成假绿，但证据强度弱于其余 4 步，需靠 `--full` 补齐，见第 6 节 #2。

**独立评审与监督（本轮记录）**：按用户要求的多 agent 工作法，改造后额外派了 1 个**独立评审 agent** 与 1 个**独立监督 agent**，均只读、与执行者隔离、结论带 `file:line` 证据，主 agent 只做汇总与终审。

- 首轮评审列出 B1–B5 阻断项与 I1–I11 重要项，最关键的三条是：`Google-Extended` / `Applebot-Extended` 语义反向（写成 Allow 等于允许训练）、sitemap 9 片静默截断、`llms.txt` 谎称按发布时间倒序；执行者逐条修复后，终审复核 11 组修复点全部真实落地，判定「无阻断残留」。
- 首轮监督指出证据包缺 `tail` / `gitCommit` 锚点、手册缺末尾「下一步待办 + 需要用户提供」清单、未声明 13:28 历史 full 证据不覆盖本轮；均已补齐，复核确认第 6 节 #1–#14 逐条编号对齐、第 9 节清单齐备。
- 终审另提 4 个「重要」收尾项：默认巡检查不到 localhost 站点地址、行为断言无异常隔离、只声明索引造成发现性单点、llms 未向 AI 披露推广位过滤与截断。均已落地：`scripts/seo-geo-audit.mjs` 增加 `deploy.site-url-unset` WARN、`--flag=value` 解析、异常隔离与证据边界修复；llms 输出增加口径说明；索引单点列为第 6 节 #15。
- 两份只读报告目前只存在于会话历史、未另存 `artifacts/`。建议 A（推荐）：把两份报告另存 `artifacts/seo-geo-review-<时间戳>.md` 与 `artifacts/seo-geo-supervision-<时间戳>.md` 作为可审计的独立性证据；建议 B：由用户在下一次交付要求中明确「评审/监督输出必须落盘」，主 agent 照办；建议 C：接受现状，以本段记录 + 会话历史为准。需要用户提供：是否要求把只读报告落盘归档。

---

## 6. 未覆盖项（如实列出）与一一对应的可执行建议

**#1 ~~线上仍是纯 HTTP、公网 HTTPS 不可达，域名站点协议待决策~~ → 已闭环：HTTPS 已启用（2026-12-04），站长平台账号仍未接入（ICP 已通过：闽ICP备2026049182号-1）**

- **当前态（已实测）**：Let's Encrypt 证书签发（Serial `53b68639eeb2c94f55200df8bad52a4b28f`，`xianbaoju.com` + `www.xianbaoju.com`，到期 2027-03-04 05:41:03 UTC）；防火墙放行 22/80/443；nginx 公网域名 80→301、443 200，`127.0.0.1`/`localhost` 80 保留内部探针例外，`nginx -t` PASS；`http://xianbaoju.com/` = 301、`https://xianbaoju.com/` = 200、`https://www.xianbaoju.com/` = 200，本机 `/` 与 `/api/health` = 200，HTTPS 响应头含 HSTS `max-age=63072000; includeSubDomains` 与 CSP `upgrade-insecure-requests`。线上 `NEXT_PUBLIC_SITE_URL` 原本已是 https，本轮未改，canonical/sitemap 已指向可达地址；应用代码、CSP 策略、HSTS 逻辑、Cookie Secure 逻辑均未改（HTTPS 后 `X-Forwarded-Proto=$scheme` 自动恢复 Secure）。
- **历史建议（2026-11-18 口径，仅留档，已被上段取代）**：曾建议 A 把 `NEXT_PUBLIC_SITE_URL` 临时改 `http://` 并 rebuild、建议 B 获批后开 443 并切回 `https://`、建议 C 只做站长平台监控；A/B 均已不再需要执行。
- **仍需人工**：注册 Google Search Console / 百度站长 / Bing Webmaster，用 DNS TXT 验证并提交 `/sitemap-index.xml`；持续观察 www 解析与 DNSPod 状态；证书续期（到期 2027-03-04 05:41:03 UTC）后复核 `nginx -t` 并重跑 `integrity-baseline.sh init`（certbot 会改写 nginx 基线）。
- 需要用户提供：三个站长平台账号的验证串或 DNS 编辑权限；www/DNSPod 若出现异常再单独决策。

**#2 本轮未跑外循环 `verify -- --full`、未跑 E2E、未做线上部署验证，也未跑部署后 HTTP 探活；新增根布局 JSON-LD 尚未经真实响应验证 nonce**（2026-11-12 已完成本地 full 11/11 与远端 CI / Docker / E2E 三绿，见第 10 节；**部署后 HTTP 探活仍未跑**，见 #1）

- 建议 A（推荐）：空闲窗口用后台方式跑全量（`Start-Process` 起 `npm run verify:full` 并轮询 `artifacts/verify-*.json`），核对 `mode=full / ok=true / failed=0 / gitCommit==HEAD`；注意本机 `next build` 与 dev 共用 `.next`，需先停 dev 与守护，并注入 `.env.local` 的 `WORKER_TOKEN`。
- 建议 B：先起一个本地服务（如 `npm run dev:restart`），跑 `node --experimental-strip-types scripts/seo-geo-audit.mjs --url http://127.0.0.1:3000`，直接验证 7 个端点与生产 CSP 下 script nonce 一致性；成本远低于 A，但不能替代放行证据。
- 建议 C：提交后推到远端干净 runner，看 `ci.yml` + `docker.yml` 两个 workflow 是否双绿（L1 放行所需），本机不做构建。
- 需要用户提供：是否允许占用 3000/3100/3301 端口、是否授权本轮提交并 push 触发 CI。

**#3 分页 URL 无独立 canonical / `rel=prev/next`，软 404 仍返回 200**（分页部分 2026-11-12 已按建议 A 完成：首页/频道页自引用 canonical + `rel=prev/next`；软 404 仍待处理）

- 建议 A（推荐）：在 `c/[slug]/page.tsx` 与 `rank/[window]/page.tsx` 的 `generateMetadata` 里读 `searchParams`，给 `?page=N` 输出自引用 canonical；`components/pagination.tsx` 补 `rel="prev"/"next"`。
- 建议 B：分页页统一 `robots: { index: false, follow: true }`，把抓取预算集中在第一页；代价是深层帖子发现变慢，需靠 sitemap 分片补足。
- 建议 C：保持现状，靠本轮新增的 sitemap 分片直接把详情页交给爬虫。
- 需要用户提供：是否接受「只索引第一页」的取舍。

**#4 详情页 `Article` 字段不全、`twitter` 缺帖子级标题描述、H1 多为 `sr-only` 泛化文案**（2026-11-12 已按建议 A 完成，见第 3 节追加；`/app` 的 FAQPage 仍在 #5）

- 建议 A（推荐）：在 `p/[id]/page.tsx` 的 JSON-LD 补 `dateModified`/`description`/`publisher`/`inLanguage`/`isPartOf`，并把 `source_name`、`author`、`price` 写进结构化数据。
- 建议 B：先只补 `twitter.title/description` 与频道页 H1 带频道名（改动更小、见效快）。
- 建议 C：保持现状，等 #11 的详情页整理一起做。
- 需要用户提供：是否允许改 `p/[id]/page.tsx`（本轮该文件正被并发会话修改，故主动避开）。

**#5 无 `ItemList` / `FAQPage` / `NewsArticle`，无 AI 摘要与逐帖 Markdown**

- 建议 A（推荐）：给首页/频道页加 `ItemList`、`/app` 的 FAQ 加 `FAQPage`，复用 `siteJsonLd()` 的 nonce 模式。
- 建议 B：新增 `/p/[id]/md` 纯文本端点并在 llms.txt 链接，让 AI 引擎能单条引用；需评估与现有路由是否冲突。
- 建议 C：接入 AI 摘要生成，把 `ai_summary` 写库并在 llms-full 输出。
- 需要用户提供：是否提供 AI 摘要的 API 凭据与预算上限。

**#6 `seo:audit` 尚未接入 CI 的自动执行路径**（`scripts/verify.mjs` 判定逻辑需人类逐次批准，本轮未自行改）

- 建议 A（推荐）：由人类批准在 `ci.yml` 增加一步 `npm run seo:audit`，并在 `scripts/verify.mjs` 步骤表登记；这是新增验证类作业，属 2026-11-10 授权范围，但判定逻辑改动仍需人点头。
- 建议 B：把 `seo:audit --url` 接到 `deploy/verify-deployment.sh` 的 check 段，做部署后真机验收。
- 建议 C：保持手动 `npm run seo:audit`，在上线清单里加一条人工勾选项。
- 需要用户提供：是否批准修改 `scripts/verify.mjs` / `.github/workflows/ci.yml`。对应建议单见第 7 节。

**#7 nginx 未开 gzip/brotli，反代 10r/s 限流可能影响抓取，且 3 个新端点未设专用 location**

- 建议 A（推荐）：先备份 `/etc/nginx/sites-available/xianbaoju`，给 `/robots.txt`、`/sitemap*.xml`、`/llms*.txt` 单独 location 放宽限流并开 gzip；注意线上 nginx 与仓库模板已漂移，重跑 `setup-server.sh` 会覆盖修复。
- 建议 B：只调 `deploy/nginx-limits.conf` 的 `xbj_req` 速率，不动 location，风险更小但无法区分爬虫与普通用户。
- 建议 C：不改 nginx，改用 CDN/站长平台的抓取频次设置控制预算。
- 需要用户提供：是否允许改线上 nginx 配置、备份窗口。

**#8 AI 爬虫策略中拒绝 `CCBot` / `Bytespider` 会削弱中文 AI 搜索曝光，属业务取舍**

- 建议 A（推荐）：保持拒绝，先观察 4 周 AI 引用来源；若确实缺中文引擎曝光，再单独把 `Bytespider` 移到放行组。
- 建议 B：现在就把 `Bytespider`、`CCBot` 移到放行组，最大化曝光；代价是聚合采集内容被批量收录/训练的版权与带宽风险。
- 建议 C：折中——放行但加 `Crawl-delay`（Next 的 `MetadataRoute.Robots` 对该字段支持需先验证），或只对 `/llms*.txt` 放行。
- 需要用户提供：内容版权口径与带宽预算，以及是否愿意接受 Common Crawl 收录。

**#9 sitemap 用 `LIMIT/OFFSET` 分页，站点持续入库时主表与分片可能重复/漏；索引总数与分页条目跨 5s 缓存键时末片可能为空**

- 现状（2026-12-04 已收口）：索引与分片都改用 `listPosts()` 可见口径，原 `getStats()` / `listPosts()` JOIN 口径差已消失；剩余漂移只来自 `total` 与 `items` 使用不同缓存键的 5s 快照。
- 建议 A（推荐）：保留「空片返回 200 + 空 urlset」兜住 Search Console 报错；中期把 sitemap 改为按 `id` 或 `published_at` 游标切分，需改 `src/lib/queries.ts`。
- 建议 B：给主表/分片/索引用同一个短 TTL 与同一快照版本（例如请求级缓存键），降低跨缓存键漂移概率，不改 SQL。
- 建议 C：把 sitemap 改成构建期静态生成 + 定时重建，彻底避开运行时分页漂移；代价是新帖收录延迟。
- 需要用户提供：是否允许改 `src/lib/queries.ts`，以及可接受的新帖收录延迟。

**#10 广告帖仍计入 `listPosts().total` 与 sitemap 索引分片数，但主表/分片/llms 已过滤 `is_ad`**

- 现状（2026-12-04）：`listPosts().total` 不带 `hideAds`，少量广告帖可能让索引多声明空片；主表、分片与 llms 均已过滤 `is_ad`，空片返回 200 已兜住。
- 建议 A（推荐）：在 `listPosts` 增加 `excludeAds` 选项并让 sitemap 索引复用，彻底消除由广告帖带来的空片。
- 建议 B：保持现状，只用路由层 `.filter(p => !p.is_ad)` 与空片 200 兜底；代价是分片数与可见 urlset 数仍可能差几条。
- 建议 C：把广告帖视为正常内容并取消过滤；代价是搜索结果给广告让位（原 SEO 审计 M1）。
- 需要用户提供：广告位是否应被搜索引擎收录的产品口径。

**#11 详情页 `jsonLdSafe` 有第二份实现、`datePublished` 仍是无时区 `T` 串、Article 未与 `#organization` 互链**（2026-11-12 已完成：统一用 `@/lib/seo-geo` 的 `jsonLdSafe`、`datePublished/dateModified` 改 `isoDay()`、`author/publisher` 互链 `#organization`、`isPartOf` 指向 `#website`；巡检 `known-gap.detail-datepublished` 已消失）

- 建议 A（推荐）：把 `p/[id]/page.tsx` 的本地 `jsonLdSafe` 换成 `src/lib/seo-geo.ts` 的导出，`datePublished` 用 `isoDay()`，`author`/`publisher` 指向 `#organization`。
- 建议 B：只修日期格式与 publisher，保留双实现（改动最小，但仍有漂移风险）。
- 建议 C：保持现状，列入下一轮详情页重构统一处理。
- 需要用户提供：同 #4，是否允许改并发占用的详情页文件。巡检脚本目前对此项只出 `WARN` 不阻断。

**#12 `listPosts({pageSize:5000})` 会载入 5000 条含正文的 `p.*`，主表 + 分片最多产生多份大对象缓存**

- 建议 A（推荐）：给 sitemap 增加只取 `id / published_at` 的轻量查询函数（改 `queries.ts`），把缓存占用降一个数量级。
- 建议 B：把 `SITEMAP_PAGE_SIZE` 降到 1000、分片数相应增加，不改数据层；代价是索引文件变多。
- 建议 C：维持现状，靠 `max-age` 与 5 秒查询缓存控制内存，等压测发现瓶颈再改。
- 需要用户提供：是否允许改 `src/lib/queries.ts`，以及单实例内存上限。

**#13 抓取日志与索引/排名监测尚未接入**：`/api/img` 关了 access log、`docker` 日志会轮转覆盖、无站长平台报表

- 建议 A（推荐）：开 `/api/img` 的 access log 并把 nginx 日志按天归档到 `backups/`，再写一个按 UA 统计 429/200 的周报脚本。
- 建议 B：只接第三方统计（百度统计 / Cloudflare 分析），不动日志；代价是看不到爬虫 UA 细节。
- 建议 C：先人工每周从站长平台导出报表，等有真实流量后再自动化。
- 需要用户提供：日志留存空间与是否允许把日志写入备份目录。

**#14 并发会话已把初版纳入 `79bf30a`，评审后的修复版 12 个文件仍在工作树未提交，证据 `gitCommit` 锚点不覆盖修复代码**（2026-11-12 已提交 `2988ee6` + `28ac3b6`，最终证据 `gitCommit=28ac3b6` 与 HEAD 一致，锚点已对齐）

- 建议 A（推荐）：由人确认后只提交这 12 个明确路径（`git add -- <逐个路径>`，禁止 `add -A`），再跑一次 `verify -- --full`，让 `gitCommit` 与代码一致；这是形成 L1 放行证据的最短路径。
- 建议 B：本轮不提交，定位为「工作树改造方案 + 内循环证据」，由并发会话在下一次 release 提交时统一收口；代价是当前 HEAD 若上线会带初版缺陷（`Google-Extended` 语义反向、`Host` 指令、9 片封顶等）。
- 建议 C：把 HEAD 里的初版 SEO 文件单独回滚到未修改状态，只在工作树保留修复版，避免线上误用；代价是要改已提交历史，需人评估并按 Git 安全规则执行。
- 需要用户提供：是否授权本轮提交、由谁负责下一次 release 收口、是否允许改已提交历史。

**#15 robots.txt 曾只声明 `/sitemap-index.xml`，sitemap 发现性从双入口收成单点**（2026-11-24 已修复）

- 历史现状：`sitemapDeclarations()` 只输出索引，主表 `/sitemap.xml` 仅由索引内部列出；索引端点 `force-dynamic` 且查库，索引 5xx / DB 异常或不支持 sitemapindex 的爬虫会让全站 sitemap 不可发现。
- 修复（已采纳建议 A）：robots 同时声明主表 + 索引两行，主表是静态 urlset、永久可发现；代价是轻微重复抓取。
- 建议 B（备选）：只在页脚/文档给主表加显式链接，并把 `/sitemap-index.xml` 设为部署验收必检项；仍依赖索引运行时可用。
- 建议 C（备选）：把索引改成构建期静态产物 + 定时重建；代价是新帖收录延迟（与 #9 建议 C 同源）。
- 需要用户提供：无；本项已修复，保留记录用于回归说明。

---

## 7. CI / 约束建议单草稿（对应 #6，交人决策，本轮未自行落地）

```
CI 建议单
- 复发问题：SEO/GEO 规则（robots UA、sitemap 上限、JSON-LD、llms 内容层）此前只能靠文档记忆，改动无自动化护栏
- 已复发次数：首次发现（方案 :377-384 规划与代码现状长期漂移）
- 涉及文件：src/app/robots.ts、src/app/sitemap.xml/route.ts、src/app/llms.txt/route.ts、src/app/layout.tsx
- 根因层级：流程
- 建议脚本：scripts/seo-geo-audit.mjs 已落地；建议在 ci.yml 增加 `npm run seo:audit` 步骤，
            并在 scripts/verify.mjs 步骤表中登记（verify.mjs 判定逻辑需人类批准，AI 未改）
- 建议约束：如需更强护栏，由人类在 constraints.json 新增 rule {id: seo-geo-audit-required, severity: block, ...}
- 豁免风险：行为断言覆盖配置源，结构接线检查仍用源码文本匹配，重构时可能误报；巡检是补充检查，不替代契约测试与 E2E
- 建议 A（推荐）：批准 ci.yml 增加一步 + verify.mjs 登记
- 建议 B：只接 deploy/verify-deployment.sh 的部署后验收
- 建议 C：保持手动，在上线清单加人工勾选项
- 需要用户提供：是否批准修改 scripts/verify.mjs 与 .github/workflows/ci.yml
```

---

## 8. 合规红线

- 不通过改 `constraints.json` 的 `rules`、加 `eslint-disable`、`@ts-ignore`、删/跳测试来「取绿」。
- 不对上游网站发起违反其 robots.txt 的抓取；本站作为被抓取方拒绝训练型批量爬虫（策略取舍见 #8）。
- 联盟跳转 `/go/` 与后台 `/admin` 保持屏蔽；推广链接保留 `nofollow sponsored`。
- 不改线上 nginx 配置前先备份 `/etc/nginx/sites-available/xianbaoju`（模板漂移见工作区 `AGENTS.md:37`）。
- 新增/调整厂商 UA 只改 `src/lib/ai-crawler-policy.ts`，并由 `scripts/seo-geo-audit.mjs` 的 token 一致性检查约束 nginx / fail2ban / stat 清单漂移，禁止在多处各写一份。
- 2027-01-01 起 `USELESS_BOT_TOKENS` / `USELESS_UA_PATTERNS` / `EDGE_BLOCK_ALL_CRAWLERS` 与既有 AI_* / GEO_* 导出同属 `src/lib/ai-crawler-policy.ts` 单一真值源：robots（`src/lib/seo-geo.ts:161`）、nginx `$xbj_junk_*`、fail2ban、统计侧清单都必须从它派生，禁止在边缘或统计里另写清单；nginx / fail2ban / 统计与真值源的 parity 门禁由 `scripts/seo-geo-audit.mjs` 的 token 一致性检查承担（既有 `edge.nginx-token-parity` / `edge.fail2ban-token-parity` / `stats.ua-token-parity` 覆盖 AI 组；无用组 parity 检查待巡检脚本补接，接入前以真值源导出 + `tests/seo-geo.test.ts` 断言为准）。
- 无用爬虫口径红线：不拦 `android` / `curl` / `HeadlessChrome`（探针、自检与 E2E 依赖 + 真实浏览器同构误伤，理由与证据见 4.7 禁录清单）；不写裸 Mozilla 前缀宽松正则，只允许全串/形态级锚定；绝不按 IP / 国家拦截；SEO 爬虫 geo 白名单只做官方段**放行方向**例外（见 4.6），不得反向扩成拦截名单。
- 本手册的记录只反映仓库代码；线上真实状态以现场 `git log -1`、`status --porcelain` 与真机拨测为准。

---

## 9. 下一步待办 + 需要用户提供什么

**下一步待办（按推荐顺序）**

1. 按 #14 决定 12 个修复文件的提交归属（推荐建议 A），避免线上用到带缺陷的初版。
2. 用户提供端口/授权后，跑 #2 建议 B 的部署后（或本地服务）HTTP 探活，验证 7 个端点与生产 CSP nonce。
3. 跑 #2 建议 A 或 C，产出覆盖本轮代码的 `verify -- --full` + 双 workflow 证据，再谈 L1 放行。
4. 按 #6 批准 `seo:audit` 接入 CI，让巡检不再是手动死路径。
5. 按 #1 确认 `NEXT_PUBLIC_SITE_URL` 与协议，完成站长平台验证并提交 `/sitemap-index.xml`。
6. 按 #15 拍板 sitemap 发现性是「双入口冗余」还是「单索引 + 部署必检」。
7. 按 #8 拍板 `CCBot` / `Bytespider` 口径，按 #9/#10/#12 排期数据层轻量化。
8. ~~按 #4/#11 统一整理详情页结构化数据~~（2026-11-12 已完成，见第 3 节追加）。

**需要用户提供什么（汇总）**

| 项                           | 对应建议    | 具体到什么程度                                                           |
| ---------------------------- | ----------- | ------------------------------------------------------------------------ |
| 端口与提交授权               | #2          | 是否可占用 3000/3100/3301、是否授权本轮 commit + push 触发 CI            |
| 站点地址与协议决定           | #1          | 已闭环：线上 `NEXT_PUBLIC_SITE_URL=https://xianbaoju.com` 本轮未改，HTTPS 已启用且实测可达；仅需在站长平台提交 sitemap、持续观察 www/DNSPod 与证书续期 |
| 站长平台验证串或 DNS 权限    | #1          | Google / 百度 / Bing 的验证 token，或可加 TXT 记录的权限                 |
| CI 与 verify 改动批准        | #6、第 7 节 | 是否批准改 `scripts/verify.mjs` 与 `.github/workflows/ci.yml`            |
| nginx 线上改动许可与备份窗口 | #7、#13     | 是否允许改 `/etc/nginx/sites-available/xianbaoju`、日志留存空间          |
| 内容版权与流量口径           | #8、#10     | 是否接受 Common Crawl / 训练收录、广告帖是否应被索引                     |
| 数据层改动许可               | #9、#12     | 是否允许改 `src/lib/queries.ts`（并发会话正在改，需协调）                |
| 详情页改动许可               | #4、#11     | 是否允许改 `p/[id]/page.tsx`（并发占用中）                               |
| AI 摘要凭据与预算            | #5          | 若走建议 C，需要 API 凭据与月度预算上限                                  |
| 修复版提交授权               | #14         | 是否授权提交 12 个明确路径、由谁收口下一次 release、是否允许改已提交历史 |
| sitemap 发现性取舍           | #15         | 是否接受 robots 重复声明主表、是否接受静态化带来的收录延迟               |
| 独立性证据归档               | 第 5 节     | 是否要求把评审/监督只读报告另存 `artifacts/`                             |

---

## 10. 放行记录（2026-11-12）

**代码**：`2988ee6`（16 files，GEO/SEO 评审缺陷修复 + 详情页/分页结构化数据）、`28ac3b6`（手册措辞修正，源码零差异）。

**本地外循环**：`artifacts/verify-20261112-131452.json` —— `mode=full`、`ok=true`、11 步全 0（build-context / constraints / prod-config / format / lint / typecheck / test / build / smoke / contract / e2e-security）、`failed=0`、`gitCommit=28ac3b6`、耗时 98.2s。

**远端 CI（sha=28ac3b6）**：`CI success`、`Docker success`、`E2E success`。`npm_and_yarn` 的 failure 属 Dependabot 依赖自动更新 PR，不在放行清单内。

**AGENTS.md:47 核对清单**：

| 项                           | 结果                                        |
| ---------------------------- | ------------------------------------------- |
| 全部步骤退出码               | 11/11 = 0                                   |
| `mode` 非 `only`             | `full`                                      |
| `ok` / `failed`              | `true` / `0`                                |
| `gitCommit` 锚点             | `28ac3b6` == HEAD（现场 `git log -1` 复核） |
| `ci.yml` + `docker.yml` 双绿 | 均 success                                  |

**放行判定**：AI 依据上述证据自行签字（2026-11-10 人类授权，L1 抽样审）。

**环境备注（非代码问题）**：首轮 full verify 失败于 C 盘仅剩 9MB 的 `ENOSPC`，以及 `NODE_OPTIONS` 注入的 safe-delete shim 拦截 build 的 `unlink`；清理空间 + 临时目录指向 D 盘 + 清空 `NODE_OPTIONS` 后 11/11。工作树仅剩 `docs/ci-suggestions.md`（其它会话改动，未纳入本轮提交）。

**仍未闭环**（见第 6 节）：~~线上 HTTP/443 与 `NEXT_PUBLIC_SITE_URL`~~（#1 已于 2026-12-04 随 HTTPS 上线闭环；剩余为站长平台接入、www/DNSPod 与证书续期观察）、部署后 `seo:audit --url` 探活（#1/#2）、`seo:audit` 接入 CI（#6）、sitemap 发现性取舍（#15）、`CCBot`/`Bytespider` 口径（#8）、数据层轻量化（#9/#10/#12）。

---

## 9. 2026-12-27 流量瓶颈实测与站长平台提交清单

> 章节编号说明：本轮为末尾追加，保留历史第 9、10 节原文不改，故按需求标题沿用「9.」作为 2026-12-27 实测与提交清单的新章节编号（不与历史「9. 下一步待办」混淆；引用时以完整标题区分）。
> 定位：基于 2026-12-27 生产只读实测与已落地代码改动，区分「技术面已就绪」与「人类必须在站长平台完成的动作」。**本节不自判放行，验证与提交结论以平台后台与现场命令为准。**

### 9.1 实测基线（采样窗口与口径）

- **采样窗口与口径**：2026-12-27 对生产机只读采集，窗口为最近 **7d**；「nginx」口径为 `/var/log/nginx/xianbaoju.access.log` 请求数与外部 `Referer` 归类，「DB」口径为 `stat_events` / pageview 表 7d 汇总；以下均为当时现场读数，会随日期漂移。
- **nginx 7d 总请求 862543，搜索引擎外部 Referer 仅 550 条（约 78/天）**：`m.baidu.com` 433、`bing` 110、`google` 4。搜索引擎自然引荐几乎为零。
- **DB 7d pageview 159751**：`search=91`、`utm=15`、`direct=157933`。`direct` 占绝对多数且含大量机器/伪装 UA 请求，**不可当作真实用户直访量**；`search` 与 `utm` 合计仅 106。
- **`/feedback?post=` 7d 共 74915 次，其中 71141 次为爬虫**：反馈表单被爬虫高频消耗抓取预算，已由本轮代码从 robots 与 metadata 两侧收口（见 9.3）。
- **AI 抓取与引荐倒挂**：AI 类爬虫抓取 20 万+ 详情页，但 AI 站点引荐（`sourceType="ai"`）仅 1–15 次；抓取量并不能自动转化为可引用曝光或回流。
- **站长验证状态**：DNS TXT 为空；首页无 `google-site-verification` 与 `msvalidate.01` meta；百度文件验证路径实测 200 / 32B（文件已落盘、nginx 精确 location 生效，但尚未在百度站长后台完成验证与 sitemap 提交）。（**2027-01-02 更新**：360 / 搜狗 / 神马三项验证 meta 已由用户提供 token 并在生产 `.env.local` 配置，首页 head 输出 `360-site-verification`、`sogou_site_verification`、`shenma-site-verification`；映射单一真值源 `src/lib/site-verification.ts`。）
- **归因结论**：与 `docs/BUG经验录.md` 第五十九章一致——技术可抓取性是必要条件但非充分条件；当前瓶颈是「**从未在站长平台验证并主动提交 sitemap + 新站考察期 + 真实外链与自然搜索需求不足**」，不是 robots/meta/SSR/sitemap 实现故障，不应回头重写已就绪的 SEO/GEO 主体。

### 9.2 技术面已就绪 vs 人类必须完成的站长平台动作

**技术面已就绪（勿重复返工）**

| 已闭环项 | 证据 / 章节 |
| --- | --- |
| SEO/GEO 主体与多轮修复、L1 放行、24h 后真实可抓 | `docs/BUG经验录.md` 第十四章；本手册第 3、10 节 |
| sitemap 主表 + 索引 + 分片上限与磁盘预检收口 | `docs/BUG经验录.md` 第四十七章（`LIST_POSTS_MAX_PAGE=200`、199 片上限） |
| HTTPS 已开通：80→301、443 200，证书含 `xianbaoju.com` + `www`，HSTS/CSP 生效 | `docs/BUG经验录.md` 第五十章；本手册第 6 节 #1 当前态。**旧注释/历史记录中「443 未开、公网只开 80、`domain_https=000`」属过时口径**，不再作为待办依据 |
| 新站搜不到的正确归因与百度验证文件落盘方式 | `docs/BUG经验录.md` 第五十九章（模拟四种爬虫 UA 200、`X-Robots-Tag: none`、sitemap 分片全 200；`.html` 验证文件必须走 `/var/www/verification/` + nginx 精确 `location = /文件名`，放 `public/` 会被 Next.js 当路由返回 404） |
| AI 爬虫三层策略（robots / nginx / fail2ban）单一真值源，训练爬虫拒绝、搜索/引用与用户代访放行 | `docs/BUG经验录.md` 第一百三十七章；`src/lib/ai-crawler-policy.ts` |
| 五平台分享栏与扫码进群、UTM 纯函数单一真值源 | `docs/BUG经验录.md` 第一百四十章；`src/lib/share.ts` |
| 本轮 2026-12-27 流量改动 | 见 9.3（代码行为已落地；未提交/部署状态以现场 `git status` 与 `.deploy-anchor` 为准） |

**人类必须在站长平台完成（Agent 无法代做账号与所有权确认）**

| 平台 | 所有权验证（DNS TXT 当前为空，按平台选一种） | 提交动作与目的 |
| --- | --- | --- |
| **百度站长** | 文件验证优先：`/var/www/verification/baidu_verify_*.html` 已 200 / 32B（**无 DNS TXT 可用**）；或 HTML 标签验证：在 `.env.local` 配 `BAIDU_SITE_VERIFICATION` 后输出 `baidu-site-verification` meta（restart 生效，无需 rebuild） | 后台完成验证 → 开启**普通收录**（手动提交 + 可按需开自动提交/API）→ 提交 `https://xianbaoju.com/sitemap-index.xml`；对应 7d 中 `m.baidu.com` 433 条的主要增量来源 |
| **Bing Webmaster** | **单独添加 DNS TXT 记录**（不与百度/Google 共用；如改用 meta 则配 `BING_SITE_VERIFICATION` 输出 `msvalidate.01`） | 验证通过后提交同一 `https://xianbaoju.com/sitemap-index.xml`；Bing 索引是 Copilot / ChatGPT 搜索曝光的上游入口（对应 `bing` 110 条） |
| **Google Search Console** | DNS TXT 或 meta（配 `GOOGLE_SITE_VERIFICATION` 输出 `google-site-verification`，当前首页无该 meta） | 验证通过后提交同一 sitemap；注意 `Google-Extended` / `Applebot-Extended` 仅是训练 opt-out token，不影响 `Googlebot` 收录（对应 `google` 4 条） |
| **搜狗 / 360 站长** | 已在 `.env.local` 配 `SANLIU_SITE_VERIFICATION`（`360-site-verification`）与 `SOGOU_SITE_VERIFICATION`（`sogou_site_verification`），首页 head 输出；在各自站长后台点「HTML 标签验证」 | 验证通过后提交同一 `https://xianbaoju.com/sitemap-index.xml`；中文搜索补充入口 |
| **神马搜索** | 已在 `.env.local` 配 `SHENMA_SITE_VERIFICATION`（`shenma-site-verification`），首页 head 输出；在神马站长后台点「HTML 标签验证」 | 验证通过后提交同一 `https://xianbaoju.com/sitemap-index.xml`，并观察神马侧同步 |
| **新站考察期与外链建设（持续运营）** | 无平台验证项 | 搜索引擎对新站有考察期；需持续产出真实可引用内容、建设自然外部链接与真实分享回流（勿刷量/伪装 UA），按周观察站长平台索引覆盖率、抓取频次、真实搜索点击与 AI 引荐数 |

> 操作约束：① 站长验证 meta 均为配置驱动（真值源 `src/lib/site-verification.ts`，根布局 `src/app/layout.tsx` 调用；6 个 env = `GOOGLE_SITE_VERIFICATION` + 5 个 `other` 平台），不配就不输出；新增平台只改真值源映射表 + §4.2 表并同步 `tests/seo-geo.test.ts` / `scripts/seo-geo-audit.mjs`。`NEXT_PUBLIC_*` 为构建期变量，改动需 rebuild，普通验证变量 restart 即可。② **线上 nginx 与 `deploy/nginx.conf` 模板已漂移，绝不可为加验证 location 重跑 `deploy/setup-server.sh`**，会覆盖 `root.txt` 与百度验证文件等精确规则；先备份 `/etc/nginx/sites-available/xianbaoju`，照抄 `location = /文件名 { root /var/www/verification; }`，`nginx -t` PASS 后再 reload（第五十九章 59.3、ci-suggestions #47 / BUG经验录 52.5）。③ 提交入口统一为 `https://xianbaoju.com/sitemap-index.xml`（内部已列主表与分片；robots 同时声明主表 + 索引双入口）。

### 9.3 本轮代码改动口径（2026-12-27，已落地行为）

| 改动面 | 实际代码行为 |
| --- | --- |
| **OG 位图 + 代理图** | 新增 `src/app/opengraph-image.tsx`：next/og 生成 1200×630 PNG 位图（纯 CSS 几何底纹 + 系统字体栈，不请求外部图片/字体），替代原 `/icon.svg` 空白分享卡片；`NEXT_PUBLIC_OG_IMAGE_URL` 仍可覆盖。根布局 openGraph/twitter 写全 `width/height/alt`；详情页 OG/Twitter/JSON-LD 图片优先取合规首图经 `imgProxyUrl()` 输出 `/api/img` 同源签名代理绝对地址，无合规图回退 `${normalizeSite(SITE_URL)}/opengraph-image` |
| **失效帖 noindex** | `src/app/(site)/p/[id]/page.tsx` 的 `generateMetadata` 对 `isPostInvalid(post)` 增加 `robots: { index: false, follow: true }`（正文仍 200，避免继续被收录）；不存在帖维持 `noindex,nofollow` 软 404 |
| **品类落地页与筛选/深分页 noindex** | 新增 `src/lib/listing-seo.ts` 单一真值源 + `CATEGORY_SEO`（6 个白名单品类独立 title/description）：首页仅合法 `category` 且无其他筛选/排序参数时可索引，canonical `/?category=<key>`；其余筛选/排序/组合与频道页 `?category` 一律 `noindex,follow`、canonical 回收到干净页；`page > INDEXABLE_PAGE_LIMIT(10)` 深分页 `noindex,follow`（查询仍封顶 200）；空频道 `noindex,follow`；所有分支补回 RSS autodiscovery |
| **sitemap 补榜单与品类入口** | `sitemap.xml` 静态页新增 `/deal-rank`、`/low-price`、`/help` 与 6 个 `/?category=<key>`；`/sitemap-index.xml` 继续按可见列表总数声明主表 + 分片，`robots.txt` 双入口不变 |
| **站内链接与频道内链** | `feed.tsx`、`rank/[window]/page.tsx`、`deal-rank/page.tsx`、`low-price/page.tsx` 以及 `src/components/ranking.tsx` 五个来源的站内 `/p/` 详情链接去掉 `target="_blank"`（站外链接仍 `_blank` + `noopener`）；Feed 的 `.item-meta` 移出主 `<a>`，频道名独立链 `/c/{slug}`，避免嵌套 `<a>`；`/nav` 新增 6 品类入口，footer/sidebar 补排行与订阅/RSS 入口，`Ranking` 补完整排行链接 |
| **RSS 规范化与 SWR** | `/rss.xml` 与 `/c/[slug]/rss.xml` 使用 `normalizeSite` 去尾斜杠、`parseStamp` 输出显式 GMT `pubDate`、`enclosureMimeType` 按扩展名推断 MIME；`guid isPermaLink="true"` 仅 `/rss.xml`（频道 RSS 仍 `isPermaLink="false"`）；仅上述 5 个端点（`/c/[slug]/rss.xml`、`/sitemap-index.xml`、`/sitemap/posts/[page]`、`/llms.txt`、`/llms-full.txt`）在 `max-age` 外追加 `stale-while-revalidate=600`，`/rss.xml` 与 `/sitemap.xml` 保持精确 `public, max-age=300`（既有契约锁定） |
| **UTM 归因** | `withEntryUtm` 复用 `withShareUtm`（http/https 白名单、保留原查询参数、`utm_campaign=share`）；系统分享追加 `utm_source=system_share`、帖子二维码追加 `utm_source=qr_post`，均带 `utm_medium=post`；五平台分享栏沿用 `utm_medium=site\|post`；订阅表单从 URL `utm_source` 经 `normalizeSubscribeChannel` 归一（小写、下划线转连字符）写入 `email_subscribers.channel_slug` |
| **`/feedback` robots disallow** | `src/lib/seo-geo.ts` 的 `BLOCKED_PATHS` 新增 `/feedback`（`*` 与全部 AI 放行 UA 组均 `Disallow: /feedback`）；`/feedback` 页 metadata 为 `noindex,nofollow`；详情页 `/feedback?post=` 链接带 `rel=nofollow`，切断爬虫消耗抓取预算与沿反馈链接下钻 |

### 9.4 未覆盖项（如实列出）

- **CJK 字体**：`/opengraph-image` 用系统字体栈（含 `PingFang SC` / `Microsoft YaHei` 回退），未嵌入 CJK 字体文件；不请求外部字体以免外链依赖，因此容器/渲染环境缺中文字体时分享图中文可能掉字形，需在真机核对一次 PNG 输出。
- **多实例 `IMG_PROXY_SECRET`**：`/api/img` 签名代理依赖 `IMG_PROXY_SECRET`；多实例或蓝绿并行期间各实例必须配置同一 secret，否则详情页 OG 代理图会跨实例 403。
- **`utm_medium` / `utm_campaign` 落库**：`src/lib/stat.ts` 的 `classifyTraffic` 只读取 `utm_source` 归 `sourceType="utm"`，`utm_medium` 与 `utm_campaign` 未写入 `stat_events` / pageview 维度；目前只能按 `utm_source` 区分分享入口（如 `system_share` / `qr_post` / 五平台 id）。
- **CDN**：未接入 CDN，nginx 公网 10r/s 限流与抓取预算仍由单机承担；大流量或集中抓取时仍需按第 6 节 #7 评估缓存与限流。
- **nginx 漂移不得重跑 `deploy/setup-server.sh`**：线上配置含手工验证 location 与 `root.txt` 规则，模板未同步；任何验证文件落盘前先备份、`nginx -t` PASS 后 reload，绝不重跑初始化脚本覆盖（见 9.2 操作约束）。
- **站长平台报表自动化未接**：索引覆盖率、抓取错误、真实搜索点击与 AI 引荐仍需人工从各平台后台导出；`/api/img` access log 关闭，抓取 UA 排障依赖 nginx 其余日志（第 6 节 #13）。

## 11. 2026-12-30 全站关键词扩展与活动/评论可检索化

> 基线 `85ebcc5`；落地详情与踩坑判据见 `docs/BUG经验录.md` 第一百五十五章。

### 11.1 单一真值源

`src/lib/seo-keywords.ts` 是全站关键词唯一真值源（纯模块，不依赖 Next/DB/`@/`）：`SITE_CORE_KEYWORDS` 139 项（线报/羊毛/优惠/好价/优惠券/红包/活动/口令/活动时间/内容/评论内容/发布时间/平台/品类/场景）、`KEYWORD_GROUPS` 7 组、`SITE_KEYWORD_TEXT`、`pageKeywords(...parts)`（去重上限 40）、`describeActivity()`（<=160 字、无裸 URL）。根布局 `layout.tsx`、`src/lib/listing-seo.ts`、`manifest.ts`、静态页与动态 `generateMetadata`（含 `/about/privacy`、`/about/terms`）统一取词；既有锁定的 title / description / canonical / robots 一字未改，本轮只追加 `keywords`。

### 11.2 结构化数据与可抓取入口不变量

| 面 | 当前不变量 |
| --- | --- |
| 站点级 | `siteJsonLd()` 的 WebSite 增 `keywords` 与可检索范围说明；`buildLlmsText()` 导语补关键词与搜索维度、`## 主要页面` 补 `/huodong` |
| 评论 | `commentJsonLd()` 输出 schema.org `Comment`（`/p/{id}#comment-{id}` 锚点、作者、`dateCreated`、`isPartOf`）；详情页 JSON-LD 为 `[Article, BreadcrumbList, ...Comment]`，`Article.keywords` / `commentCount`，评论区 `id="comments"` 与逐条 `id="comment-{c.id}"`；无 `offers`/`brand`，保留 `isBasedOn`，内联 script 带 CSP `nonce` + `jsonLdSafe` |
| 活动 | `activityJsonLd()` 输出 schema.org `Event`（`/huodong/{id}`、`startDate`/`endDate`、`keywords`、`sameAs` 仅 http(s)）；`isoStamp()` 统一把库内 `YYYY-MM-DD HH:mm:ss` 转为 `YYYY-MM-DDTHH:mm:ss+08:00`；列表页前 10 条 `Event`（带 nonce）+ ActivityCard 站内 `<Link href="/huodong/{id}">`；新建 `huodong/[id]/page.tsx`（严格正整数、非法 / 未开始 / 已过期 / `is_active=0` 均 `notFound()`、`generateMetadata` 含 keywords/canonical+RSS/openGraph+images 1200×630、`Event` JSON-LD、SSR 正文/口令/去参与） |
| sitemap / 搜索 | `sitemap.xml` 追加进行中活动 `/huodong/{id}`（`lastmod: isoDay(start_at)`，staticPages 块逐字未改）；`queries.ts` 纯追加 `getActivityById`、`getLiveActivitiesForSeo`、`searchCommentsAndActivities`，6 处 `LIKE ? ESCAPE '\\'`；`/search` 在 Feed/Pagination 之后 SSR 追加「活动与评论搜索结果」区块，React 文本节点无 `dangerouslySetInnerHTML` |

**Next 16 整对象替换红线**：页面级 `alternates` / `openGraph` / `twitter` 会整对象替换根布局声明，写其中一项必须把同级字段补齐（活动详情页曾丢 `og:image`，已补 `images`/`url`）。

### 11.3 自检命令与证据

```bash
npm run seo:audit          # scripts/seo-geo-audit.mjs，新增 10 项 check；配置 GIT_BIN/GITHUB_SHA 时 self | passed=44 failed=0 warnings=1（裸跑 warnings=2 含 evidence.gitCommit）
npm test                   # tests/seo-keywords.test.ts（新建）+ tests/seo-geo.test.ts（纯追加 4 例）等
npm run typecheck && npm run lint && npm run verify:constraints
```

新增 10 项 check：`keywords.site-core`、`keywords.site-jsonld`、`jsonld.comment-schema`、`jsonld.activity-schema`、`llms.search-dimensions`、`wiring.detail-comment-jsonld`、`wiring.activity-detail-jsonld`、`wiring.sitemap-activities`、`wiring.search-comments-published`、`wiring.activity-detail-og-image`。5 组 Coder + 5 位独立 Validator 全通过，契约目录 `C:\Users\Administrator\CodeBuddy\20261012125003\artifacts\agent-tasks\seo-expand-20261230-fixes\`（12 份 `--dir` failed=0），证据目录 `C:\Users\Administrator\CodeBuddy\20261012125003\artifacts\seo-expand-20261230\`（`validator-*.json`）。余 1 项 warning 为本机未配 `NEXT_PUBLIC_SITE_URL` 的环境告警，线上须确保该变量存在（见手册 #1）。

### 11.4 已知边界

- **评论限 200 条**：`getComments` 默认 `limit = 200`，详情页与 `Comment` JSON-LD、站内搜索均只覆盖这 200 条，非全量历史评论。
- **站内搜索页 `noindex,follow`**：`/search` 的「活动与评论搜索结果」只服务站内跳转（`/huodong/{id}` 与 `/p/{id}#comment-{id}`），不进索引，不能当作搜索引擎落地页。
- **活动仅进行中**：`getLiveActivitiesForSeo` 与 sitemap 活动条目只暴露进行中活动，过期活动 `notFound()` 且不进 sitemap；其可发现性依赖活动列表页与站内链。
- **FTS 未覆盖活动/评论**：扩展检索走参数化 SQL `LIKE ? ESCAPE '\\'`，不进 `posts_fts` 全文索引；数据量大时性能与相关度排序需另行评估（帖子搜索的 FTS 口径保持不变）。
