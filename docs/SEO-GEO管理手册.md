# 线报局 SEO / GEO 管理手册

> 建立时间：2026-11-11
> 适用范围：`xianbaoju.com` 线上的搜索引擎收录（SEO）与生成式引擎可引用性（GEO）
> 权威顺序：`constraints.json` → `AGENTS.md` → 本手册 → CHANGELOG。冲突时以前者为准。

---

## 1. 本轮读过的经验规则（开工依据）

| 规则 | 出处 | 对本轮的约束 |
| --- | --- | --- |
| 改主项目前先读 `AGENTS.md` + `constraints.json`，跑 `verify:constraints` 基线 | `AGENTS.md:6-12` | 本轮先读、先跑基线再动手 |
| 当前 L1 抽样审（AI 自证放行），放行须核对退出码 + 证据包 `mode`/`ok`/`failed`/`gitCommit` + `ci.yml`/`docker.yml` 双绿 | `AGENTS.md:36-50`、`constraints.json:6-26` | 本轮**不宣布放行**，只给内循环证据并如实标注未跑外循环 |
| 证据真实、落盘 `artifacts/`，只贴代码视为未交付 | `AGENTS.md:17-19,76-98` | 巡检脚本自动落盘 JSON 证据 |
| 让最短路径 = 正确路径：规范要落成 CI / 脚本检查 | `AGENTS.md:16` | 抽单一配置源 `src/lib/seo-geo.ts` + 巡检脚本 + 单测 |
| 禁止改 `rules` 数组、放宽检查严格度、放宽/删除 `tests/**` 既有断言 | `AGENTS.md:25,48,122`、`constraints.json:5,23` | 本轮只**新增**测试，未改任何既有断言 |
| 同类错误第 2 次出现 → 交 CI/约束建议单给人 | `AGENTS.md:100-114` | 第 7 节给出建议单草稿，由人决定是否接入 CI |
| `JSON.stringify` 不转义 `<`，JSON-LD 必须 `.replace(/</g,"\\u003c")` | `docs/BUG经验录.md:197` | `jsonLdSafe()` 为唯一实现，带单测 |
| Trusted Types 与 `dangerouslySetInnerHTML`：服务端 SSR 注入不受影响（生产构建实测） | `docs/BUG经验录.md:292-298` | 新增的根布局 JSON-LD 沿用同一模式，并带 nonce |
| 干净 runner 无 `NEXT_PUBLIC_SITE_URL`，删掉回落会让 sitemap/RSS/robots 契约断言失败 | `docs/上线就绪报告-20261109.md:29` | 保留 localhost 回落，真实域名由部署侧注入 |
| 并发会话共享工作树，HEAD 持续漂移；任何「当前状态」必须现场复核 | `docs/BUG经验录.md:385-390` | 本轮现场 `git log -1` = `95ecb99`，只改未被并发占用的路径 |
| 线上 nginx 与仓库模板漂移；重跑 `setup-server.sh` 会覆盖修复 | 工作区 `AGENTS.md:37` | 本轮**不改** `deploy/nginx.conf`，线上变更列为人工待办 |
| SEO 规格原计划：`ItemList`/`Organization`、sitemap 分段 + 索引 + ping、llms.txt 作为 AI 入口 | `线报局-深度复刻方案.md:377-384` | 本轮落地 sitemap 分段索引、站点级 Organization/WebSite、llms 可引用内容层 |
| `cjx8` robots 封 AI 爬虫、详情页有 WAF，抓取源冻结 | `constraints.json:108-116`、`docs/ci-suggestions.md:22-28` | 本站作为**被抓取方**的策略独立；但内容为聚合采集，故拒绝训练型批量抓取 |

---

## 2. 现状盘点结论（改前）

| # | 缺口 | 关键证据 |
| --- | --- | --- |
| 1 | 站点绝对 URL 基座不稳：`NEXT_PUBLIC_SITE_URL` 回落 `localhost:3000`，线上只有 80、443 未监听，无站长验证 | `layout.tsx:7,16`（改前）、`robots.ts:3`、`AGENTS.md:32`（工作区） |
| 2 | robots 只有 `User-agent: *`，AI 爬虫无差别放行；`Disallow: /api/` 把图片代理与机器可读端点一起挡掉 | `robots.ts:5-16`（改前） |
| 3 | 单文件 sitemap 硬上限 5000 条，库已近 3 万；静态页 `lastmod` 每次请求都变；详情 `lastmod` 用无时区 `T` 串 | `sitemap.xml/route.ts:12,15-21,37`（改前） |
| 4 | `llms.txt` 只有目录与礼仪说明，AI 引擎拿不到可引用的实体化事实；无 `llms-full.txt` | `llms.txt/route.ts:10-35`（改前） |
| 5 | 全站只有详情页 `Article` + `BreadcrumbList`，无站点级 `WebSite`/`SearchAction`/`Organization` | `p/[id]/page.tsx:125-154` |
| 6 | 没有 SEO/GEO 的自动化护栏：既有测试不覆盖 robots、metadata、JSON-LD、llms、sitemap 语义 | `tests/api-contract.test.ts:207-296` |

---

## 3. 本轮落地清单

| 文件 | 改动 | 为什么 / 影响面 |
| --- | --- | --- |
| `src/lib/seo-geo.ts`（新增） | SEO/GEO 单一配置源：AI 爬虫分组、屏蔽/放行路径、sitemap 分片算法、XML/JSON-LD/Markdown 净化、llms 文本生成、站点实体图谱 | 规则集中可测；不依赖 Next/DB，单测与巡检脚本可直接 import |
| `src/app/robots.ts` | 改为调用 `buildRobots()` | 通用 + 8 个引用型 AI 爬虫显式放行；7 个训练型爬虫拒绝；`Allow` 覆盖 `/api/img`、`/api/feed` |
| `src/app/sitemap.xml/route.ts` | 改用统一生成器 | 静态页 `lastmod` 同日稳定、详情用无时区日期；新增 `changefreq`；主表仍为 `<urlset>`，不破坏既有契约/E2E |
| `src/app/sitemap-index.xml/route.ts`（新增） | 运行时按 `getStats().posts` 生成 `<sitemapindex>` | 分片数随库增长自动变化，robots.txt 保持静态不查库 |
| `src/app/sitemap/posts/[page]/route.ts`（新增） | 第 `N` 片对应主表之后的 5000 条 | 覆盖 5000 条之外的历史详情页；越界返回 404 |
| `src/app/llms.txt/route.ts` | 从纯目录升级 | 最近 30 条实体化事实（标题/频道/平台/价格/来源/时间/原文链接）+ 机器可读入口 + 引用规范 |
| `src/app/llms-full.txt/route.ts`（新增） | 最近 200 条带摘要的扩展清单 | 给 AI 引擎更长可引用上下文；摘要剥掉外链明文 |
| `src/app/layout.tsx` | 输出站点级 JSON-LD（带 nonce）；站长验证 meta 配置驱动 | `WebSite` + `SearchAction` + `Organization` 互链；未配验证 token 时不输出 |
| `scripts/seo-geo-audit.mjs`（新增） | 静态契约巡检 + 可选 HTTP 探活，证据落盘 | 把「规则」变成可跑的检查 |
| `tests/seo-geo.test.ts`（新增） | 10 组单测 | 覆盖 robots 策略、分片边界、XML 转义、JSON-LD XSS、llms 文本 |
| `package.json` | 加 `seo:audit` 命令；`npm test` 纳入新单测 | 最短路径 = 正确路径；未改任何既有断言 |

**未触碰**（并发会话正在改 / 需人工批准）：`p/[id]/page.tsx`、`(site)/page.tsx`、`deploy/nginx.conf`、`scripts/verify.mjs`、`constraints.json`、`docs/ci-suggestions.md`。

---

## 4. 管理机制（日常怎么用）

### 4.1 本地 / CI 巡检

```bash
# 静态契约（默认，无需 DB / 服务），证据落盘 artifacts/seo-geo-audit-<时间戳>.json
npm run seo:audit

# 指定证据路径
node scripts/seo-geo-audit.mjs --out artifacts/seo-geo-audit.json

# 部署后探活（追加 6 个 HTTP 检查）
node scripts/seo-geo-audit.mjs --url http://127.0.0.1:3000
```

- 任一 `FAIL` → `exitCode=1`；`WARN` 只提示不失败（例如响应里出现 `localhost:3000` 绝对地址）。
- 证据包含 `generatedAt / os / node / mode / gitCommit / passed / failed / checks / exitCode`。
- 静态检查项见 `scripts/seo-geo-audit.mjs` 的 `staticChecks()`；新增 SEO/GEO 规则时**同步加检查**，否则等于没有护栏。

### 4.2 环境变量（部署侧注入，代码不写死）

| 变量 | 用途 | 未配置的后果 |
| --- | --- | --- |
| `NEXT_PUBLIC_SITE_URL` | `metadataBase`、canonical、sitemap、robots host、llms、RSS、JSON-LD `@id` 的绝对地址 | 全部指向 `http://localhost:3000`，收录与 AI 引用失效 |
| `GOOGLE_SITE_VERIFICATION` | Google Search Console 验证 meta | 无验证标签，需改用 DNS TXT 验证 |
| `BAIDU_SITE_VERIFICATION` | 百度站长验证 meta | 同上 |
| `BING_SITE_VERIFICATION` | Bing Webmaster（`msvalidate.01`）验证 meta | 同上 |

> 注意：`NEXT_PUBLIC_*` 是**构建期**变量，改了必须 rebuild；其余变量 restart 即可（工作区 `AGENTS.md:33`）。

### 4.3 上线前 6 步（运营 SOP）

1. 确认线上 `NEXT_PUBLIC_SITE_URL` 与协议一致：当前公网只有 80、443 未监听，若写 `https://…` 而证书未签发，canonical/sitemap 会指向不可达地址。
2. `npm run seo:audit -- --url <线上地址>`（或走反代后的 `http://127.0.0.1:3000`），确认 6 个端点全 200、无 localhost 绝对地址。
3. 在站长平台完成域名所有权验证（meta 或 DNS TXT），提交 `/sitemap.xml` 与 `/sitemap-index.xml`。
4. 抽样核对：详情页 canonical 自引用、`Article` JSON-LD、首页 `WebSite` JSON-LD、`<title>` 唯一。
5. 看抓取日志 `/var/log/nginx/xianbaoju.access.log`：确认爬虫没有吃到 429（server 级 `xbj_req=10r/s`），`/api/img` 的 `access_log off` 会丢图片抓取日志。
6. 每周记录：索引覆盖率、sitemap 已提交/已索引、关键词排名、AI 引用曝光。数据未接入前，本步只能人工导出报表。

### 4.4 AI 爬虫策略口径

- **放行（引用型）**：`GPTBot`、`OAI-SearchBot`、`ChatGPT-User`、`ClaudeBot`、`Claude-Web`、`PerplexityBot`、`Google-Extended`、`Applebot-Extended` —— 能带来 AI 搜索曝光与回链。
- **拒绝（训练/批量型）**：`CCBot`、`Bytespider`、`meta-externalagent`、`Amazonbot`、`YouBot`、`cohere-ai`、`anthropic-ai` —— 内容来自聚合采集，批量训练抓取既无引用回链，又有版权与抓取预算风险。
- 调整口径只改 `src/lib/seo-geo.ts` 的两个数组，并同步改 `tests/seo-geo.test.ts` 与巡检脚本的 UA 清单；**不要**在多个路由里各写一份。

---

## 5. 回归护栏

| 检查 | 命令 | 抓什么 |
| --- | --- | --- |
| 约束扫描 | `npm run verify:constraints` | 8 条 block/manual 规则，含图床白名单与 `NEXT_PUBLIC_*` 密钥 |
| 单测 | `npm test` | 含 `tests/seo-geo.test.ts` 新增 10 组 |
| 类型 / lint / 格式 | `npm run typecheck` / `npm run lint` / `npm run format:check` | 路由与配置源的类型一致性 |
| SEO/GEO 巡检 | `npm run seo:audit` | robots / sitemap / llms / JSON-LD 静态契约 |
| 契约 + 冒烟 | `npm run verify -- --full` | `/sitemap.xml` 仍以 `<?xml` 开头、内容类型含 xml、各端点 200 |
| E2E | `npm run e2e` | `e2e/security.spec.ts` 会从 sitemap 正则取 `/p/(\d+)`，主表结构不可改成 `sitemapindex` |

---

## 6. 未覆盖项（如实列出）与一一对应的可执行建议

**#1 线上仍是纯 HTTP、443 未监听，域名/ICP 备案未闭环，站长平台账号未接入**

- 建议 A（推荐，成本最低）：先按当前 HTTP 现状把 `NEXT_PUBLIC_SITE_URL` 设成 `http://<域名或IP>` 并 rebuild，保证 canonical/sitemap 指向可达地址；命令：`cd /srv/xianbaoju && sudo docker compose --env-file .env.local up -d --build`。
- 建议 B（根治，需证书与备案）：`sudo certbot --nginx --redirect` 开 443，`deploy/verify-deployment.sh` 验收 301/HSTS/200，再把 `NEXT_PUBLIC_SITE_URL` 改 `https://` 并 rebuild。代价：国内收录前置依赖 ICP 备案。
- 建议 C（只做监控，不改网络）：注册 Google Search Console / 百度站长 / Bing Webmaster，用 DNS TXT 验证，先拿到索引量与抓取统计，再决定 A 或 B。
- 需要用户提供：域名备案状态、证书/443 放行决定、三个站长平台账号的验证串或 DNS 编辑权限。

**#2 本轮未跑外循环 `verify -- --full`、未跑 E2E、未做线上部署验证**

- 建议 A（推荐）：在空闲窗口用后台方式跑全量：`Start-Process` 起 `npm run verify:full` 并轮询 `artifacts/verify-*.json`，核对 `mode=full / ok=true / failed=0 / gitCommit==HEAD`。注意本机 `next build` 与 dev 共用 `.next`，需先停 dev 与守护，并注入 `.env.local` 的 `WORKER_TOKEN`。
- 建议 B：直接推到远端干净 runner，看 `ci.yml` + `docker.yml` 两个 workflow 是否双绿（L1 放行所需），本机不做构建。
- 建议 C：只跑轻量子集 `npm run test:contract` + `npm run smoke`，适合快速回归但不构成放行证据。
- 需要用户提供：是否允许占用 3000/3100/3301 端口、是否授权本轮提交并 push 触发 CI。

**#3 分页 URL 无独立 canonical / `rel=prev/next`，软 404 仍返回 200**

- 建议 A（推荐，改动小）：在 `c/[slug]/page.tsx` 与 `rank/[window]/page.tsx` 的 `generateMetadata` 里读 `searchParams`，给 `?page=N` 输出自引用 canonical；`components/pagination.tsx` 补 `rel="prev"/"next"`。
- 建议 B：分页页统一 `robots: { index: false, follow: true }`，把抓取预算集中在第一页；代价是深层帖子发现变慢，需靠 sitemap 分片补足。
- 建议 C：保持现状，靠本轮新增的 sitemap 分片直接把详情页交给爬虫，不动分页语义。
- 需要用户提供：是否接受「只索引第一页」的取舍。

**#4 详情页 `Article` 字段不全、`twitter` 缺帖子级标题描述、H1 多为 `sr-only` 泛化文案**

- 建议 A（推荐）：在 `p/[id]/page.tsx` 的 JSON-LD 补 `dateModified`/`description`/`publisher`/`inLanguage`/`isBasedOn`，并把 `source_name`、`author`、`price` 写进结构化数据。
- 建议 B：先只补 `twitter.title/description` 与频道页 H1 带频道名（改动更小、见效快）。
- 建议 C：保持现状，等 #7 的内容重写一起做。
- 需要用户提供：是否允许改 `p/[id]/page.tsx`（本轮该文件正被并发会话修改，故主动避开）。

**#5 无 `ItemList` / `FAQPage` / 站点级 `NewsArticle`，无 AI 摘要与逐帖 Markdown**

- 建议 A（推荐）：给首页/频道页加 `ItemList`、`/app` 的 FAQ 加 `FAQPage`，复用 `siteJsonLd()` 的 nonce 模式，成本约半天。
- 建议 B：新增 `/p/[id]/md` 纯文本端点并在 llms.txt 链接，让 AI 引擎能单条引用；需评估与现有路由是否冲突。
- 建议 C：接入 AI 摘要生成（需要 API 凭据与额外成本），把 `ai_summary` 写库并在 llms-full 输出。
- 需要用户提供：是否提供 AI 摘要的 API 凭据与预算上限。

**#6 `seo:audit` 尚未接入 CI，nginx 未开 gzip/brotli，反代 10r/s 限流可能影响抓取**

- 建议 A（推荐）：由人类批准在 `ci.yml` 增加一步 `npm run seo:audit`（新增验证类作业属授权范围，但 `scripts/verify.mjs` 判定逻辑仍需人批准，故本轮未自行改）。
- 建议 B：把 `seo:audit --url` 接到 `deploy/verify-deployment.sh` 的 check 段，做部署后真机验收。
- 建议 C：nginx 侧给 `/robots.txt`、`/sitemap*.xml`、`/llms*.txt` 单独 location 放宽限流并开 `gzip`；**必须先备份服务器配置**，因为线上 nginx 与仓库模板已漂移，重跑 `setup-server.sh` 会覆盖修复。
- 需要用户提供：是否允许改线上 nginx 配置、是否批准 CI 作业变更。

**#7 采集合规与内容原创性仍是排名上限**

- 建议 A（推荐）：按 `constraints.json:108-116` 的 `no-new-cjx8-source` 逐步迁到授权 API/RSS，只保留标题 + 链接 + 来源回链。
- 建议 B：为每条线报补「编辑要点/更新时间/有效期」结构化块，提升页面差异度与可引用性。
- 建议 C：维持现状，把 SEO 目标限定为品牌词与频道词，不追求泛词排名。
- 需要用户提供：授权源清单与合规口径（哪些内容可全文展示）。

---

## 7. CI / 约束建议单草稿（交人决策，本轮未自行落地）

```
CI 建议单
- 复发问题：SEO/GEO 规则（robots UA、sitemap 上限、JSON-LD、llms 内容层）此前只能靠文档记忆，改动无自动化护栏
- 已复发次数：首次发现（方案 :377-384 规划与代码现状长期漂移）
- 涉及文件：src/app/robots.ts、src/app/sitemap.xml/route.ts、src/app/llms.txt/route.ts、src/app/layout.tsx
- 根因层级：流程
- 建议脚本：scripts/seo-geo-audit.mjs 已落地；建议在 ci.yml 增加 `npm run seo:audit` 步骤，
            并在 scripts/verify.mjs 步骤表中登记（verify.mjs 判定逻辑需人类批准，AI 未改）
- 建议约束：如需更强护栏，由人类在 constraints.json 新增 rule {id: seo-geo-audit-required, severity: block, ...}
- 豁免风险：静态源码文本匹配可能因重构误报；巡检是补充检查，不替代契约测试与 E2E
```

---

## 8. 合规红线

- 不通过改 `constraints.json` 的 `rules`、加 `eslint-disable`、`@ts-ignore`、删/跳测试来「取绿」。
- 不对上游网站发起违反其 robots.txt 的抓取；本站作为被抓取方拒绝训练型批量爬虫。
- 联盟跳转 `/go/` 与后台 `/admin` 保持屏蔽；推广链接保留 `nofollow sponsored`。
- 不改线上 nginx 配置前先备份 `/etc/nginx/sites-available/xianbaoju`（模板漂移见工作区 `AGENTS.md:37`）。
- 本手册的记录只反映仓库代码；线上真实状态以现场 `git log -1`、`status --porcelain` 与真机拨测为准。
