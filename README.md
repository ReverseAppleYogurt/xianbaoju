# 线报局

> 全网线报，一局掌握。信息密度型线报站：采集 → AI 压缩 → 去重 → 实时推送 → 多渠道分发。

## 快速开始

需要 Node.js 22+。

```bash
npm install
cp .env.example .env.local   # 可选，改密码/密钥
npm run dev:safe             # 推荐：http://localhost:3000，幂等 + 自动清残留
```

> **Windows 上不要用 `Start-Process` / 直接 `npm run dev` 拉起常驻服务**：那样启动的进程属于调用方 shell 的作业对象，shell 一退出 dev 就跟着死，表现就是「localhost 拒绝连接」。`dev:safe` 用 `Win32_Process.Create` 让 dev 挂在 WmiPrvSE 下，能真正常驻；它还会杀掉残留的 `next build`、清 `.next/lock`、轮转日志、等 `/api/health` 返回 200。
>
> 想在本地长期挂住服务可以再开一个终端跑 `npm run dev:watch`（每 30s 探测，连续 2 次失败自动调 `dev:safe` 恢复，日志在 `data/logs/watch-dev-*.log`）；`npm run dev:watch -- -Once` 只探测一次。守护有单实例锁，**停止方式**：按 `%TEMP%\zhxb-watch-dev.lock` 里的 PID 结束对应 powershell 进程，锁会在 `finally` 里自动清除。
>
> **跑 `npm run build` 前先停掉守护**：build 与 dev 共用 `.next`，并发会争抢 `.next/lock`，卡住的 build 还会让页面请求超时（实测 `/c/peiqi` 曾连续 2 次超时，杀掉卡住 27 分钟的 build 后立即恢复）。IDE 的后台任务若会周期性触发构建，`start-dev.ps1` 在恢复时会自动清掉残留 build。

首次启动自动建库：建好 25 个频道与 39 个真实采集源，**不再播种演示内容**（v0.9.1 起老的演示数据会在启动时自动清一次）。数据库是 `data/zhxb.db` 单文件。

```bash
npm run db:reset     # 清库，下次启动重新播种
npm run db:backup    # 备份到 data/backups/，保留最近 7 份
npm run build && npm start
```

后台：`/admin`，密码由 `ADMIN_PASSWORD` 配置。仅当 `NODE_ENV=development` 且 `ALLOW_INSECURE_DEV=1` 显式放行开发态时才使用开发默认口令；其余情况（含 `NODE_ENV` 误配）未配置时生成一次性随机密码写入 `data/.admin-password`（600），不回退公开口令。

## 功能

### 前台

- 一行一条线报流（频道首字色块 + 标题 + 时间/评论/平台，有图时前置缩略图），20 条/页，置顶优先
- **SSE 实时增量**：后台发布/采集入库 → 秒级出现在首页并高亮，带「N 条新线报」胶囊；断线降级 30s 轮询
- 悬停浮层预览正文、右键菜单（复制标题/链接、标记已读、移除此条）
- 已读置灰：本地 localStorage + 登录后服务端同步
- 频道页、**全文检索**（FTS4 + BM25，标题/平台/正文加权，支持「京东 好价」多词 AND）、搜索结果**关键词高亮**、输入框**搜索联想**、1h/3h/6h 排行
- 详情页：正文、价格/平台标签、直达转链、评论、收藏、同频道推荐、JSON-LD
- `/go/[id]`：域名白名单 + 点击埋点 + 302
- 主题三态：默认 / 暗黑 / **上班模式**（伪装成新标签页，`⌘/Ctrl+Shift+H`）
- 移动端抽屉侧栏、两行标题；PWA manifest；Web Push Service Worker
- 全站 `sitemap.xml` / `rss.xml`、频道级 `/c/[slug]/rss.xml`、`/llms.txt`、JSON-LD 结构化数据
- 邮箱验证码登录（无 SMTP 时验证码回显在页面上，便于内测）、收藏页
- 信息流原生广告位（标注「推广」）

### 后台（自研）

- 概览：已发布/今日/待审核/累计点击；一键生成演示线报（验证全链路）
- 审核队列、置顶、下架、删除；手动发布（可直接发布或存草稿）
- 频道管理（新增/启停、前缀字与配色）
- **采集源管理**：5 种类型的源、单源/全量抓取、成功率、运行日志
- **源调试器**：`/admin/sources/debug`，填 URL + 选择器即时预览解析结果，不入库
- **评论审核**：通过 / 屏蔽 / 删除，前台只展示 published
- **推送通道**：Bark / ntfy / 钉钉 / 飞书 / 企微 / Web Push，测试发送、失败计数、推送日志
- **广告位**：位置、启停、时间窗

### 运维

- `GET /api/health`：库延迟、SSE 连接数、数据量、最近运行（未鉴权只返回 `ok/status/uptimeSec`，明细需带 `x-worker-token` 或 `Bearer`）
- `GET /api/suggest?q=`：搜索联想（真实搜索词 + 标题词频 + 频道/平台名，单 IP 60 次/分钟）
- `GET /api/scheduler`：调度轮次、上次执行、各源成功率
- `POST /api/worker/run`：外部触发采集（`x-worker-token` 校验 + 限流）
- `POST /api/push/test`：不落库验证通道配置
- `node scripts/loadtest.mjs --base=http://localhost:3001`：HTTP + SSE 压测，报告写到 `docs/loadtest-*.md`
- `node scripts/backup.mjs` / `npm run db:backup`：备份保留 7 份
- `DB_PATH=data/xxx.db`：切换数据文件（压测/多环境隔离）
- `GET /api/metrics`：Prometheus 文本格式（库大小、今日入库、源停摆数/低成功率数、逐源 last_run 秒数），鉴权同采集接口（`x-worker-token` 或 `Bearer`），未带凭证返回 401；因含库大小与源清单，不对公网公开

### 工程管理

```bash
npm run format:check # Prettier 校验
npm run lint         # ESLint（Next Core Web Vitals + TS）
npm run typecheck    # tsc --noEmit
npm test             # node:test，204 例（lib / fts / suggest / paging / ingest / queries / post-images / jd-union / affiliate / inbound-links 十个文件；ingest / queries 是写路径集成测试）
npm run db:stats     # 数据库体检：条数/空频道/源运行情况/索引同步（--json 机读）
npm run worker:run   # 手动触发采集（可带源 id；不用自己拼 token 和 JSON）
npm run probe:authors -- --source 12  # 聚合栏目作者覆盖探测（调 limit / maxPerAuthor 前用）
npm run dev:restart  # Windows：重启本地 dev（按端口杀进程再起，等 /api/health）
npm run dev:safe     # Windows：幂等干净启动（清残留 build/.next lock，WMI 常驻，推荐）
npm run dev:watch    # Windows：守护，连续 2 次 health 失败自动拉起（-- -Once 单次探测）
npm run build        # 生产构建（standalone）；与 dev 共用 .next，跑前先停 dev/守护
npm run smoke        # 起生产服务打 23 条关键路由
npm run scan:console # 浏览器控制台扫描（异常/console.error/HTTP 4xx-5xx）
npm run e2e          # Playwright 交互测试（桌面 10 条）
npm run e2e:all      # 桌面 + 移动端
npm run e2e:visual   # 视觉回归（先 e2e:update 生成基线）
npm run test:contract # 接口契约（OpenAPI + Ajv）
npm run soak -- --duration=180 --spawn  # 稳定性压测（内存/SSE 泄漏）
npm run loadtest     # 压测，报告写 docs/
```

- CI：`.github/workflows/ci.yml`，push/PR 跑 `npm run verify -- --full`（约束/护栏/生产配置/风格/lint/类型/单测/构建/冒烟/契约/安全 E2E 共 14 步）+ `check-evidence.mjs` 放行证据门禁（mode/锚点/步骤集合机器校验）
- Docker：`.github/workflows/docker.yml`，干净 runner 上 compose 构建 + 运行期验证（**放行必绿之一**）
- E2E：独立工作流 `.github/workflows/e2e.yml`（2026-11-29 起每周一 + 手动，浏览器层用例由 `ci.yml` 的 verify --full 覆盖），构建后跑 Playwright 桌面 + 移动端（不含视觉基线）；稳定性压测 `soak.yml` 2026-11-29 起仅手动触发（原每周 31 分钟占满免费额度）
- 安全扫描：CodeQL 目前**仅手动触发**（私有仓库 GHAS 许可未开通，开通后恢复 push/PR/schedule）；Dependabot（npm 周更 / Actions 月更）
- 放行只看 `ci.yml` + `docker.yml` 双绿（另看 emergency 门禁），判据见 `AGENTS.md` 第 2 节
- 规范与流程：`docs/工程规范.md`；扫描记录：`docs/质量检查.md`；**已踩过的坑与证伪结论：`docs/BUG经验录.md`**
- 版本记录：`CHANGELOG.md`；Node 版本：`.nvmrc` + `engines`
- 依赖审计：改动 `package.json` / `package-lock.json` 的 PR 会在 CI 阻断式跑 `npm audit --omit=dev` 与全量审计；master push、每日 03:17 UTC 与手工触发由 `security-audit.yml` 全量巡检，也可手动复跑

### 上线前检查

- 安全：登录/评论/接口限流、Cookie HttpOnly+Secure、转链白名单、安全响应头、错误边界
- 数据：后台「清理演示数据」、首轮真实源抓取、`npm run db:backup` 验证
- 外部：域名备案已通过（闽ICP备2026049182号-1，2026-12-04 用户提供）；HTTPS 已于 2026-12-04 上线（证书含 www、公网域名 80→301、443 200、HSTS/CSP 生效），Web Push / PWA 的 HTTPS 前置已满足，VAPID 真实值与浏览器订阅授权仍需人工；环境变量（ADMIN_PASSWORD/ADMIN_SECRET/WORKER_TOKEN/VAPID）、监控拨测；www/DNSPod 与证书续期继续观察
- HTTPS 当前态（2026-12-04 实测）：`http://xianbaoju.com/` → 301；`https://xianbaoju.com/`、`https://www.xianbaoju.com/` → 200；服务器本机 `http://127.0.0.1/`、`/api/health` → 200（内部探针例外）；HSTS `max-age=63072000; includeSubDomains` 与 CSP `upgrade-insecure-requests` 已生效。线上 `NEXT_PUBLIC_SITE_URL` 原本已是 https，本轮未改。
- 完整清单见 `docs/上线清单.md`，压测结论也在里面

## 采集管线

```
定时触发(POST /api/worker/run)
  → 适配器抓取（demo / rss / json / html）
  → 清洗（去表情、链接、噪声）
  → AI 标题重写（LLM 或规则降级）
  → 风险词过滤
  → 指纹去重（sha1(源+URL)）+ 全文索引召回候选 + 三元组相似度（阈值 0.82）
  → 频道路由（作者优先 > 栏目 > 源默认频道）
  → 入库（含转链白名单校验）
  → SSE 广播 → 多通道推送
```

源配置示例：

| type | config |
|---|---|
| `demo` | `{"deck":0}`（内置演示池，按 deck 取不同品类） |
| `rss` | `{"limit":8}`，`url` 填 feed 地址 |
| `json` | `{"itemsPath":"data.list","titlePath":"title","urlPath":"url","descPath":"desc"}` |
| `html` | `{"item":".feed-block","title":"a","link":"a","desc":".desc"}` |

`html` 还支持：`titleAttr`（标题优先取属性，如 `title`）、`titleStripRegex`（去掉标题前缀字）、`descAttr`（取属性当正文，如 `data-tooltip`）、`category` + `excludeCategories`（按来源栏目过滤/路由）、`limit`（单次条数，上限 100）、`pages`（往后翻几页，1–10，默认 1）+ `pageUrl`（分页模板，`{n}` 替换页码）+ `pageDelayMs`、`maxPerAuthor`（同一作者最多取几条，用于扫整页时保证作者覆盖）、`authorConst`（整页都是同一个博主时直接写死作者，用于路由）、`publishedAt` + `publishedAtAttr`（原文发布时间）、`platformSelector`、`detail` + `detailSelector` + `detailDelayMs` + `detailLimit`（二次进详情页取正文/图片/价格，默认只抓前 10 条）。

`weibo` 支持 `mode`：`search`（关键词搜索，默认）/ `hot`（热搜）/ `timeline`（热门流）/ **`author`（按博主定向）**。`author` 模式配 `names`（昵称）、`uids`（微博 uid）、`keywords`（补充搜索词，逗号分隔）、`searchPages`；配了环境变量 `WEIBO_COOKIE`（登录态）就直接拉博主时间线，没配就用访客 Cookie 按昵称搜、只保留本人微博。

### 已接入的免登录公开源

下表只列代表性来源，完整清单（39 条）见 `src/lib/defaults.ts` 的 `REAL_SOURCES`。

| 源 | 类型 | 频率 | 说明 |
|---|---|---|---|
| 线报酷 · 最新线报 | html + 详情页 | 10 分钟 | 遵守其 robots（不抓 `/smzdm/`、`/link`），只取标题/摘要/原文链接并标注来源；按来源栏目（好单线报/微博线报/酷安/豆瓣买组…）自动路由到对应频道 |
| 线报酷 · 微博线报 | html + 详情页 | 20 分钟 | `/category-weibo/` 栏目；栏目里混着二十多个博主，往**后翻 5 页**（`pages: 5`，一页约 100 条）+ 每作者 2 条 + `limit: 100`，再按 `data-louzhu`（作者）分流到各自频道，认不出的落「微博搜索」。更新慢的博主（天涯花花）只在第 2 页以后出现，不翻页就永远采不到 |
| 线报酷 · 豆瓣买组 / 豆瓣拼组 | html + 详情页 | 60 分钟 | `/category-douban-maizu/`、`/category-douban-pinzu/`；论坛帖闲聊多，只保留标题 ≥10 字 |
| 线报酷 · 赚客吧 / 小嘀咕 | html + 详情页 | 45 / 60 分钟 | 论坛版块；必须带价格或优惠信号（`requireDeal`）才入库，闲聊转草稿 |
| 少数派 · RSS | rss | 60 分钟 | 官方 RSS，用于「其他线报」频道 |
| 微博搜索 · 线报 / 羊毛 / 好价 | weibo（访客 Cookie） | 15–25 分钟 | 免账号：访客 Cookie + `weibo.com/ajax/statuses/search`，按时间取博文；带价格/优惠信号的才入库 |
| 微博博主 · 妖娆本娆 / 白给王酸菜 | weibo（`mode: author`） | 60 分钟 | 这两位根本没进线报酷的微博栏目（25 页 2500 条里 0 条），只能从微博取：配 `WEIBO_COOKIE` 按 uid 拉时间线；没配就用访客 Cookie 按昵称搜多页多关键词、只保留本人 |
| 超级线报 · 妖娆本娆 / 白给王酸菜 / 天涯花花 | html（第三方频道页） | 60 分钟 | 对标站 `?cat=17/20/11` 的公开结构化列表：`li[data-id]` + `data-tooltip` 原文 + `data-time` 精确时间 + 平台；用 `authorConst` 归频道、`titleStripRegex` 去标题前缀字、`publishedAtAttr` 保留原文时间。来源名写明出处、链接指向对方帖子页 |
| 演示源 ×3 | demo | — | **v0.9.1 已下线**（不再创建，历史内容与运行记录已由启动迁移清理）；`demo` 类型仍保留给后台自建源调试 |

### 频道路由与内容质量

- **作者优先**：聚合站一个栏目里混着多个博主（线报酷「微博线报」分类页挂着十几个），列表项自带 `data-louzhu`，按作者映射到各自频道；作者不认识再看栏目（`span.badge-cat`），最后回落源默认频道。规则集中在 `src/lib/routing.ts`（纯函数，有单测）
- **历史归位**：早期只有栏目没有作者，历史内容都堆在一个频道里。启动时按来源 URL 路径前缀幂等回填（`/douban-maizu/`→豆瓣买组、`/weibo/`→微博搜索、`/haodan/`→白菜省钱君…），只改 `channel_id`
- **质量门**：列表项 class 带 `dead` 的（线报酷的失效帖）直接跳过；论坛/小组栏目可配 `minTitleLength` 与 `requireDeal`（价格/优惠信号正则），把「ios 27可以地区了」这类闲聊挡在外面；已入库的旧闲聊由启动自检转草稿
- 列表页的 `data-price` 会直接作为价格写入，不必依赖详情页抽取
- **正文与配图**：详情页优先取配置的选择器，取不到才按 `.article-content → .content → article → main` 逐个兜底（取第一个够用的，不取最长），并先移除 `script/style`；正文再经 `cleanDetailText()` 去掉面包屑、作者日期行、举报、版权声明、评论区与内联脚本残片；配图取正文首图，兜底 `og:image`，微博源直接用博文首图
- 来源站图片域名不固定，前端用原生 `<img>` + `referrerPolicy="no-referrer"`（避免防盗链），不走 next/image 白名单
- 侧栏只展示有内容的频道（当前频道除外），避免 0 条频道占位置

### 微博免登录（访客 Cookie）

不注册账号也能拿微博数据，链路是官方的「访客系统」：

1. `POST passport.weibo.com/visitor/genvisitor`（`cb=gen_callback` + 指纹 JSON）→ 拿 `tid`
2. `GET passport.weibo.com/visitor/visitor?a=incarnate&t=<tid>` → 拿 `SUB` / `SUBP` 访客 Cookie
3. 带 Cookie 调 `weibo.com/ajax/*`：

| 端点 | 用途 | 实测 |
|---|---|---|
| `/ajax/statuses/search?q=线报` | 综合搜索（线报主来源） | ✅ |
| `/ajax/side/hotSearch` | 热搜榜 | ✅ |
| `/ajax/feed/hottimeline` | 热门微博流 | ✅ |
| `/ajax/profile/info?uid=` | 用户资料 | ✅ |
| `m.weibo.cn/api/container/getIndex` | 移动端接口 | ❌ `ok:-100`，要真登录 |
| `/ajax/statuses/mymblog` | 用户时间线 | ❌ 403（配 `WEIBO_COOKIE` 登录态后可用，是「按博主定向」的完整路径） |

Cookie 进程内缓存 25 分钟，过期自动重取；`WEIBO_COOKIE` 失效（401/403）会自动退回访客 Cookie，不会一次打挂所有微博源。搜到的内容还要过三道过滤：转发链/抽奖话术、长度、必须含价格或优惠机制（`元/券/折/满减/立减/到手/补贴/口令/密包…`），否则转草稿；`mode: "author"` 不套价格那一条（博主本身就是线报号）。

免登录获取的关键点：列表页拿标题与链接 → 详情页取正文与购买链接 → 平台识别 + 价格抽取 → 相似度去重。整套流程不依赖任何账号 Cookie。

### 独立抓取器（零依赖）

`tools/fetch.mjs` 是一个不依赖任何 npm 包的命令行抓取器，可以直接跑在任意 Node 18+ 环境，也可以把结果推回站点：

```bash
node tools/fetch.mjs                                  # 线报酷最新 10 条
node tools/fetch.mjs --source=ixbk --limit=5 --detail  # 含详情正文/平台/价格
node tools/fetch.mjs --source=sspai --limit=5          # 少数派 RSS
node tools/fetch.mjs --source=weibo --keyword=线报      # 微博搜索（访客 Cookie，免账号）
node tools/fetch.mjs --source=weibo --mode=hot         # 微博热搜
node tools/fetch.mjs --source=weibo --mode=timeline    # 热门微博流
node tools/fetch.mjs --source=douban                   # 豆瓣小组（多数需登录）

# 抓完直接入库（走站点的去重 → AI → SSE → 推送）
node tools/fetch.mjs --limit=5 --detail \
  --push=http://localhost:3000/api/import --token=$WORKER_TOKEN
```

参数：`--source` `--limit` `--detail` `--json` `--save` `--delay` `--push` `--token`。
输出：终端对齐表格 + `scraped/<source>-<时间>.json`，统计里给出原始数、去重数、带价格/带正文数量与耗时。

对应接口：

```bash
POST /api/import            # header: x-worker-token
{ "sourceName": "外部抓取 · ixbk", "channelSlug": "xianbaoku",
  "items": [{ "title": "...", "url": "...", "description": "...",
              "category": "好单线报", "platform": "京东", "price": 29.9 }] }
```

导入的条目与内置采集共用同一套流水线：指纹去重 + 相似度去重 + AI 标题 + 栏目路由 + SSE 广播 + 推送。

### 调度

应用内置调度器（`src/instrumentation.ts` 启动）：每 60 秒检查一次，按每个源的 `interval_min` 决定是否抓取，每轮最多同时跑 4 个源，单实例串行执行。

```bash
curl -H "x-worker-token: $WORKER_TOKEN" http://127.0.0.1:3000/api/scheduler   # 调度状态 + 各源成功率
```

### 生产必须配外部调度（P0）

内置调度器是进程内的 `setInterval`，**web 进程一停，采集就静默停摆**。实测 25 小时里只有 12.5 小时在线、其余时间零产出，而 `/api/health` 一直返回 `ok`。生产部署请务必：

1. 用系统 cron / 计划任务每 5 分钟触发一次（脚本已处理 token 请求头与 JSON 转义）：
   ```bash
   */5 * * * * cd /path/to/site && WORKER_TOKEN=xxx npm run worker:run >> /var/log/zhxb-worker.log 2>&1
   ```
   Windows 计划任务同理，程序填 `cmd.exe`，参数 `/c cd /d <项目目录> && npm run worker:run`。
2. 外部拨测**带 token** 打 `/api/health`，检查 `stalledSources` 是否非空——该字段列出「超过 2 倍周期仍未运行」的活跃源，是发现停机的唯一信号。
3. 建议设 `DISABLE_SCHEDULER=1`，让节奏完全由外部调度掌握；两套并存时 `tryLock` 会挡住同源并发，但会留下 busy 记录。

- 备份建议 cron：`10 3 * * * cd /path/to/site && npm run db:backup`（容器里用 `DB_PATH` 指定库、`BACKUP_DIR` 把备份放到另一块盘）

> 注意：v0.9.10 起数据层是 better-sqlite3（SQLite + WAL）的**单文件库**，采集写入必须发生在 Next.js 进程里（所以走 API 而不是独立 worker 进程）。限流、缓存、采集锁都是进程内实现，多实例会互相打架：单实例部署，要上多实例先迁 PostgreSQL。
> `npm run worker:run` 走 `x-worker-token` 请求头，**不再支持 `?token=`**；未设置 `WORKER_TOKEN` / `ADMIN_SECRET` 时采集接口一律 401。

### 响应压缩

Next 16 生产模式**自带 gzip 且已生效**：实测首页 162KB → **25.7KB**（6.3:1）。

验收方式（必须用 curl，不要用 Invoke-WebRequest 或浏览器 DevTools，它们会自动解压并隐藏该头）：

```bash
curl -s -o NUL -D - -H "Accept-Encoding: gzip" https://你的域名/ | grep -i content-encoding
# 期望输出：Content-Encoding: gzip
```

反代层可再加 brotli（比 gzip 再小 15-20%），非必需：

```nginx
brotli on;
brotli_comp_level 5;
brotli_types text/html text/css application/javascript application/json image/svg+xml;
```

## 容器部署

`docker-compose.yml` 编排 `web` + `backup` 两个服务，几个不显然的点：

- **先修权限再降权**：`docker-entrypoint.sh` 以 root 启动，按 `DB_PATH` 推导数据目录并 `chown -R app:app`，再用 `gosu app` exec 成 `app`（uid 999）。Dockerfile 里的 `chown` 只写进镜像层，`./data:/app/data` 这种 bind mount 会在运行时覆盖那一层的属主 —— 不修就是首次落盘 EACCES，而健康检查只要进程活着就绿，表现为「容器 healthy 但永远没数据」。数据目录 chown 失败**直接不启动**（宁可不启动，也不要绿着写不进库）；`BACKUP_DIR` 的 chown 允许失败（可能挂在 NFS root squash 上），不拖垮启动
- **备份走独立卷 + sidecar**：`BACKUP_DIR=/backups` 挂 `./backups`，`backup` 服务每天执行一次 `node scripts/backup.mjs`（保留最近 7 份），`./data` 对它只读挂载（`:ro`），备份进程改不到业务库
- **两个服务都开 `init: true`**：用 tini 当 PID 1 转发 SIGTERM；sql.js 是内存态 + 定时/退出落盘，收不到信号会丢掉最后一段写入
- **首次部署**：`mkdir -p data backups && docker compose up -d --build`。直接 up 也可以，entrypoint 会自动建目录并 chown；但 `./backups` 要落在另一块盘/另一个卷才有意义
- **资源**：sql.js 整库读进内存，容器内存建议 ≥ 库文件大小 × 3，否则 full GC 前容易 OOM（compose 里 `deploy.resources` 已留注释样板）

## 环境变量

| 变量 | 未配置时的行为 | 说明 |
|---|---|---|
| `ADMIN_PASSWORD` | 仅显式放行开发态用默认口令；其余生成一次性随机密码（写入 600 文件） | 后台密码，生产必配（不再有公开默认口令） |
| `ADMIN_SECRET` | 生成进程内随机密钥，重启后后台会话失效 | 后台 Cookie HMAC，生产必配 |
| `USER_SECRET` | 复用 `ADMIN_SECRET`；两者都缺时同样用进程内随机密钥 | 用户会话签名，生产必配 |
| `WORKER_TOKEN` | 复用 `ADMIN_SECRET`；**两者都缺时采集/运维接口一律 401** | 采集接口令牌，生产必配 |
| `SEED_DEMO` | 不写入演示数据 | 只有显式 `1` 且库为空时才写入演示数据，默认关闭 |
| `SMTP_PORT` / `SMTP_USER` / `SMTP_PASS` / `SMTP_FROM` | 端口默认 465（隐式 TLS），其余端口按 STARTTLS 协商；发件人缺省用 `SMTP_USER`，再缺省 `no-reply@<SMTP_HOST>` | 登录验证码发信明细；配了 `SMTP_HOST` 就真发（此前是只打日志的假实现） |
| `BACKUP_DIR` | 默认写到 `data/backups/` | 备份输出目录，建议指到独立卷（如容器里的 `/backups`） |
| `SMTP_HOST` | 生产环境拒绝登录（不再回显验证码） | 邮箱验证码发信，生产必配 |
| `TRUST_PROXY` | 留空则不采信任何转发头（全部落 `local` 单桶）；反代部署必须显式设为 `1`/`nginx`/`cloudflare` | 影响限流键来源，生产漏配会导致全站共用限流桶 |
| `ALLOW_PRIVATE_SOURCES` | `1` 时允许采集本地/内网测试源 | 默认关闭，防 SSRF |
| `AI_API_KEY` | 空 | 不填走规则版标题 |
| `AI_BASE_URL` / `AI_MODEL` | DeepSeek | 任意 OpenAI 兼容服务 |
| `NEXT_PUBLIC_VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` | 空 | Web Push 密钥，`npx web-push generate-vapid-keys` |
| `NEXT_PUBLIC_SITE_URL` | localhost | 绝对链接、RSS、sitemap |

## 技术栈

Next.js 16.4（App Router / RSC / Turbopack）+ React 19 + TypeScript + Tailwind v4；SQLite（better-sqlite3 + WAL）+ 手写 SQL 仓储；SSE + 进程内事件总线；HMAC 签名 Cookie 双会话（后台/用户）；cheerio + fast-xml-parser 解析；web-push 下发。

### 全文检索（FTS4 + BM25）

sql.js 官方 wasm 只编译了 FTS3/FTS4（`USING fts5` 会报 `no such module: fts5`），所以选 FTS4，其余全部自己做：

- **中文分词**：simple 分词器会把整段汉字当一个 token，「线报」搜不到「线报酷最新线报」。入库前用 `cjk_tokens()` 把汉字拆成单字（空格分隔），查询时同样拆字并用短语匹配（`"线 报"`），靠位置信息复现子串检索；「红包 淘宝」这类多词输入拼成 `"红 包" AND "淘 宝"`，纯英文走前缀（`jd*`）
- **排序**：FTS4 没有 `bm25()`。用 `matchinfo(t,'pcnalx')` 取出命中数 / 文档长度 / 文档频率，在 JS 里算 BM25（`k1=1.2, b=0.75`，列权重 标题 8 / 平台 4 / 正文 1），再通过自定义函数 `fts_rank()` 交给 SQL 排序
- **一致性**：`posts_fts` 虚表 + `AFTER INSERT/UPDATE/DELETE` 三个触发器同步，应用层所有写入路径都被覆盖；启动时比对行数与 `channels_meta.fts_version`，不一致就全量重建（当前 1 千条约 25–150ms）
- **兜底**：索引不可用或输入全是符号时回退 `LIKE`，功能不降级
- **去重**：入库去重的候选从「最近 300 条」改成「全库 FTS 召回前 40 + 最近 300 条」的并集，仍用三元组相似度（0.82）精算

⚠️ sql.js 的 `db.export()` 内部是「关库 → 读文件 → 重开库」，**自定义函数会全部丢失**，所以每次落盘后都要重新注册 `cjk_tokens` / `fts_rank`（见 `src/lib/db.ts` 的 `flush()`）。

### 高亮与搜索建议

- **高亮**：`extractTerms()` 用与检索同一套分组规则把查询拆成原文片段，`splitByTerms()` 做大小写不敏感、长词优先、互不重叠的切片，`<Highlight>` 再拼成 `<mark class="hl">`。只用 React 节点拼接、不做 `dangerouslySetInnerHTML`，标题里带 `<script>` 也不会被解析；配色走 `--hl-bg` / `--hl-color`（暗色主题单独一套）
- **建议**：`GET /api/suggest?q=` 三路召回，按可信度加权排序（真实搜索词 1000+ > 频道/平台名 600 > 标题词频 450；包含命中降档）：
  1. `search_queries` 表的真实搜索词（搜索页首页记账，同词 60s 内只写一次）—— 最准，随使用越来越准
  2. 标题 + 正文词频词典：中文 2–4 字 n-gram + 英文词，语料取最新 2000 篇（单篇正文截 800 字，剔除「来源/抓取时间」模板行，`www/com/html` 等 URL 噪声词进黑名单）；词频门槛 cjk2=8/cjk3=6/cjk4=4，并做「碎片吸收」（`红果短` 被同频的 `红果短剧` 吃掉）；词典约 2500 词、构建约 250ms，启动时预热，缓存 10 分钟或新增 50 条重建
  3. 频道名 / 平台名
- 前端 140ms 防抖 + `AbortController` 取消旧请求，↑↓ 选择 / Enter 进入 / Esc 关闭，`role=combobox` + `listbox` 无障碍；无 JS 时表单仍是普通 `GET /search`
- 纯逻辑都在 `src/lib/suggest-core.ts`，与 DB 解耦，可单测；换 PG/Meilisearch 只改 `suggest.ts` 的取数

### 为什么用 SQLite(WASM)

方案原本写 PostgreSQL 18 + Drizzle。本机 `better-sqlite3` 原生模块一打开数据库就段错误（Node 22.12 + macOS 11，源码重编译亦然），为保证 clone 即跑，改用纯 WASM 的 sql.js。

SQL 都收在 `src/lib/queries.ts`，换 PG 只需替换 `src/lib/db.ts` 与两处方言（`IFNULL`、`date('now','localtime')`）。

## 目录

```
src/
  app/
    (site)/          首页/频道/详情/排行/搜索/收藏/登录/推送/关于/导航
    admin/           登录 + (protected) 概览/频道/采集/推送/广告
    api/             feed(SSE+轮询) rank worker health metrics push read suggest import
    go/[id]/         转链 302
    sitemap.xml/ rss.xml/ manifest.ts robots
  components/        feed/ranking/masthead/sidebar/push-opt-in/...
  lib/               db fts suggest queries seed defaults ingest fetchers ai dedupe push auth user-auth
data/zhxb.db         本地库（gitignore）
scripts/backup.mjs   备份
public/sw.js         Web Push Service Worker
```

## 还没做

- 直连博主时间线仍需登录态：访客 Cookie 下 `mymblog` 403、`m.weibo.cn` 432/`ok:-100`、`weibo.cn` 跳登录页。现在的组合是「聚合栏目翻页 + 对标站公开频道页 + `mode: author` 访客搜索兜底」；`WEIBO_COOKIE` 仍留作更强的升级路径。另：`妖娆本娆` 连对标站都停在 10-30（疑似博主停更/改名），只能补到存档为止
- HTML/JSON 源的选择器调试仍要手写 config：`/admin/sources/debug` 只能「填 JSON → 试抓 → 看解析结果」，没有点选页面元素的图形化拾取，解析结果也不能一键写回源配置
- 用户画像与个性化推荐（评论审核与反垃圾已上线：限流 6 条/5 分钟 + 去外链 + 200 字 + 10 分钟去重）
- 多实例部署：前置条件是 sql.js 迁到 PostgreSQL（`db/schema.postgres.sql` 与 `docs/PG迁移.md` 已就绪，切换本身未做）
- 向量语义去重（现为 FTS 召回 + 三元组相似度 0.82 精算）

## 合规

线报以「摘要 + 来源标注 + 跳转原文」呈现，不整篇搬运；采集遵守 robots 与平台协议，控制频率；不使用非商用许可的爬虫库；转链只走官方联盟；ICP 备案已通过（闽ICP备2026049182号-1，2026-12-04 用户提供），备案号展示由本轮代码补齐；HTTPS 已上线（2026-12-04，证书含 www、公网域名入口实测可达），当前不接联盟投放。
