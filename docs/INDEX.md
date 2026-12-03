# 交接手册（项目总索引）

> **这份文件是「换人 / 换 AI 接手」的唯一入口。** 新会话、新同事先读这一页，再按需跳转。
> 原则：这里只放**索引与硬事实**（路径、地址、命令、判据），教程与长篇分析留在各自文档里，避免两处漂移。
> 最后核对：**2026-12-04**（SEO/GEO 护栏提交 `eec6451` 已 CI/Docker/E2E 三绿并蓝绿上线 active=`ciying-web:3000`，window=150s，证据 `artifacts/verify-ci-eec6451.json` / `artifacts/deploy-verify-eec6451.txt` / `artifacts/seo-geo-audit-online-eec6451.json`；仓库 public；12-01 多 agent 修复 P2-1 `/c/:slug` 真 404 + noindex、P2-3 proxy 只读句柄可观测/重建/`closeStore` 清理，证据 `artifacts/verify-ci-2fecc68.json`。12-02 接续提交链 `adbe6fb`（限流 LRU 淘汰计数 + 搜索词去重修正）→ `02faef3`（minimatch override 到 11.0.10，dev-only 全量 audit 归零，建议单 #43）→ `d17297d`（P2-6 `revalidatePath` 独立兜底、P2-4 scan-console 待删队列）；后两者 CI + Docker 双绿、`npm test` 562/562，证据 `artifacts/verify-ci-02faef3.json` / `verify-ci-d17297d.json`。线上已依次蓝绿部署 `02faef3`（window=146s）与 `d17297d`（window=106s），部署后验收 `artifacts/deploy-verify-02faef3.txt` / `deploy-verify-d17297d.txt` 全 PASS；随后 `932ecb7`（本页锚点同步）与 `0c9fa51`（A3 平台推断接入真实入库路径、A5 新增平台回填脚本并修 expiry 幂等，`npm test` 566/566，双绿证据 `artifacts/verify-ci-0c9fa51.json`）已完成，`0c9fa51` 亦已蓝绿上线（window=149s，active=ciying-web:3000，验收 `artifacts/deploy-verify-0c9fa51.txt` PASS）；随后 `e3e9575`（lint 未使用参数清理）已蓝绿上线（window=81s，active=ciying-web-g:3001，验收 `artifacts/deploy-verify-e3e9575.txt` PASS，CI/Docker 双绿证据 `artifacts/verify-ci-e3e9575.json`）；随后 `52cc081`（本页锚点同步，CI/Docker 双绿证据 `artifacts/verify-ci-52cc081.json`）已推送。随后 `0b8e5b6`（A1 迁移 v24 `posts.group_key` / v31 `ad_slots.placement` / v32 `ad_slots.weight` + schema 同步 + `tests/migrations-a1.test.ts`）完成全量门禁（`npm test` 571/571、定向 10/10、typecheck/format/lint/constraints 全绿）、CI + Docker 双绿（证据 `artifacts/verify-ci-0b8e5b6.json`，mode=full/ok=true/failed=0/gitCommit=0b8e5b6，15/15 步 exit 0）并蓝绿上线（window=106s，active=ciying-web:3000，验收 `artifacts/deploy-verify-0b8e5b6.txt` 全 PASS、前门探针 200/200/404/404，线上锚点已同步）。随后 `ff98fcc`（经验录 45.5–45.7 + 建议单 #45）与 `4db2501`（#45 修复：`backup-drill.mjs` 的 `pickBackup()` 改为按 mtime 取最新 + 排除 pre-fix 快照 + 体积告警，新增 3 负测，`npm test` 574/574、定向 5/5，CI + Docker 双绿证据 `artifacts/verify-ci-4db2501.json` 15/15 步 exit 0）完成，并蓝绿上线（active=ciying-web-g:3001，验收 `artifacts/deploy-verify-4db2501.txt` 全 PASS）；线上默认参数重跑演练 `ok=true`、自动选中 541MB 最新备份、不再误选 34MB 旧快照，证据 `artifacts/backup-drill-2026-12-02.json`。随后 `c1dcdc3`（经验录第 46 章：统计 IP 排除口径 / 精细示意轮廓 / 转链标注方案）与 `e9e23ae`（第 46 章实现收尾：修 stat-collect 相对 import 导致的 `post-facts.test.ts` ERR_MODULE_NOT_FOUND；修点击徽标按 PV key 过滤导致 GeoIP 下恒不渲染的阻断问题；补 bits=0/32/IPv6 CIDR 与交叉粒度徽标守护测试；同步 features/admin.md 口径）完成，`npm test` 581/581、format/typecheck/lint/verify:constraints 全绿，CI + Docker 双绿证据 `artifacts/verify-ci-e9e23ae.json`（mode=full/ok=true/failed=0/gitCommit=e9e23ae，15/15 步 exit 0），并蓝绿上线（window=128s，active=ciying-web:3000，验收 `artifacts/deploy-verify-e9e23ae.txt` 全 PASS、前门探针 200/200/404/404，线上锚点已同步到 e9e23ae）。随后 `2c0027c`（全体 `stat_events` 类型——pageview/click/crawler/sec/dwell/ui_click/login——统一在 `recordStat(event, ip?)` 入口排除本机/私网与 `ADMIN_ALLOWED_IPS`，完整 IP 只留在内存；后台导航改「访客数据统计」；新增 `recordStat` 调用点二参机器门禁；`npm test` 589/589、format/typecheck/lint/verify:constraints 全绿，CI + Docker 双绿证据 `artifacts/verify-ci-2c0027c.json`，mode=full/ok=true/failed=0/gitCommit=2c0027c，15/15 步 exit 0）已蓝绿上线（window=135s，active=ciying-web-g:3001，验收 `artifacts/deploy-verify-2c0027c.txt` 全 PASS、前门探针 200/200/404/404，线上锚点已同步）。随后 `01f75f2`（用户明确授权变更对外隐私口径：`stat_events` v33 新增 `ip_full` 保存完整来源 IP，仅后台可见、随统计明细保留 180 天；在线/安全/转链点击三个 IP TOP10 展示完整 IP + 现有 GeoIP 地址，历史数据回退脱敏段；同一 IP 不因 region 拆行；PV/UV 补中文；`npm test` 597/597、format/typecheck/lint/verify:constraints 全绿，CI + Docker 双绿证据 `artifacts/verify-ci-01f75f2.json`，mode=full/ok=true/failed=0/gitCommit=01f75f2，15/15 步 exit 0）已蓝绿上线（window=109s，active=ciying-web:3000，验收 `artifacts/deploy-verify-01f75f2.txt` 全 PASS、前门探针 200/200/404/404，线上锚点已同步）。随后 `a478dc2`（用户确认把业务点击计数也纳入同一排除口径：`trackClick()` 在 `link_clicks` / `post_links.clicks` / `posts.pv` 三处写入前复用 `isExcludedStatIp` 早退，前台点击数与热榜与访客数据统计一致；改前线上快照 `artifacts/click-counters-before-01f75f2.json` = 125/125/125，改后复核未回退；`npm test` 599/599，format/typecheck/lint/verify:constraints 全绿，CI + Docker 双绿证据 `artifacts/verify-ci-a478dc2.json`，mode=full/ok=true/failed=0/gitCommit=a478dc2，15/15 步 exit 0）已蓝绿上线（window=131s，active=ciying-web-g:3001，验收 `artifacts/deploy-verify-a478dc2.txt` 全 PASS、前门探针 200/200/404/404，线上锚点已同步）。随后 `701a6fb`（E2E 证据截图 + 历史点击口径标记：`e2e/admin.spec.ts` 新增「证据截图」用例，截图落盘 `artifacts/admin-analytics-ip.png` / `admin-analytics-online-ip.png` / `admin-analytics-click-ip.png`；本地 `E2E_FORCE_DEV=1` 绕开陈旧 `.next/BUILD_ID` 导致的旧文案假失败，截图确认完整 IP 与地址不截断；`CLICK_COUNTER_HISTORICAL_NOTE` 在后台累计点击卡与详情页 `{post.clicks} 次转链` 标注历史口径，不回滚旧值；`npm test` 599/599，CI + Docker 双绿证据 `artifacts/verify-ci-701a6fb.json`，mode=full/ok=true/failed=0/gitCommit=701a6fb，15/15 步 exit 0）已蓝绿上线（window=104s，active=ciying-web:3000，验收 `artifacts/deploy-verify-701a6fb.txt` 全 PASS、前门探针 200/200/404/404，线上锚点已同步）。随后 `9dc0395`（用户「全部授权开工」：v34/v35/v36 新增 `link_clicks.is_clean` / `post_links.clicks_clean` / `posts.pv_clean`，后台累计卡、详情页转链数、排行页与热榜 score 改用干净口径，旧累计不回滚；`.github/workflows/e2e.yml` 增加 master push 触发并上传 `artifacts/admin-analytics-*.png`；`npm test` 606/606，CI/Docker/E2E 三绿）与 `55c31eb`（把干净口径文案从写死 15:03 UTC 改为「v34/v35/v36 迁移启用后」，避免与实际迁移时点漂移；`npm test` 606/606，CI/Docker/E2E 三绿，CI 证据 `artifacts/verify-ci-55c31eb.json` mode=full/ok=true/failed=0/gitCommit=55c31eb/15/15 步 exit 0；远端 E2E SHA 对齐，截图归档 `artifacts/e2e-55c31eb/`）已蓝绿上线（最终 window=102s，active=ciying-web:3000，验收 `artifacts/deploy-verify-55c31eb.txt` 全 PASS、前门探针 200/200/404/404，线上锚点已同步）。**换 AI 交接**：A1 迁移、#45 与第 46 章均已交付完毕，无遗留未提交代码；`stat_events` 已全类型排除 admin IP 并按授权保存完整来源 IP 供后台审计，`link_clicks` / `post_links.clicks` / `posts.pv` 也已同口径排除后台点击；下一步待办见第 7 节，**不要在生产执行回填脚本 `--apply`**；#1 ICP 用户已明确忽略，#3 账号/备份外部依赖暂停。数字类信息一律现场复核）。

---

## 0. 五分钟上手

```powershell
# 本机 node / git 都不在 PATH，必须用绝对路径
$node = 'C:\Users\Administrator\.workbuddy\binaries\node\versions\22.22.2-6\node.exe'
$git  = 'C:\Users\Administrator\.workbuddy\binaries\PortableGit\versions\1.3.0\cmd\git.exe'
$proj = 'C:\Users\Administrator\CodeBuddy\xianbaoju'

& $git -C $proj log -3 --oneline          # 现在在哪
& $git -C $proj status -sb                # 有没有未提交改动（并发会话会持续改）
$env:PATH = "$(Split-Path $node);$env:PATH"
cd $proj; npm run verify:constraints      # 基线必须是绿的
npm run db:stats                          # 数据现状（条数/带图/空频道/各源最近运行）
```

阅读顺序（缺一步不要动手）：

1. 本文件 → 2. `AGENTS.md`（规则）→ 3. `constraints.json`（机器可读 block 规则）→ 4. `docs/BUG经验录.md` 速查 6 条。
   改代码前再读 `docs/工程规范.md`；找活干看 `docs/人工待办.md`。

---

## 1. 项目索引

| 项 | 值 |
|---|---|
| 产品名 | 线报局（工程名 `xianbaoju`） |
| 真实目录 | `C:\Users\Administrator\CodeBuddy\xianbaoju` |
| 旧路径 | `...\CodeBuddy\20261020143254`、`...\CodeBuddy\线报局` 均为指向真实目录的 **junction**，三路径同一份仓库 |
| 临时脚本区 | `C:\Users\Administrator\CodeBuddy\20261012125003`（本机排查脚本/截图/报告，**不是**项目） |
| 版本 | `package.json` 的 `version` = `0.9.36`，与 `CHANGELOG.md` 顶部 `v0.9.36` 一致（发版时两处同时改）。**线上锚点（2026-12-04 现场核对）**：`eec6451`（sitemap 索引改用 `listPosts().total` 可见口径、主 sitemap 新增 `/subscribe`、robots/sitemap/llms 机器端点契约与源码守卫、文档口径同步；本地 9 门全 0、`npm test` 607/607、契约 37/37、smoke 30/30、seo:audit self 26/26 + IP 35/35；CI/Docker/E2E 全绿，蓝绿 active=`ciying-web:3000`，window=150s），验收见 `artifacts/deploy-verify-eec6451.txt`，CI 证据见 `artifacts/verify-ci-eec6451.json`，线上 SEO 证据见 `artifacts/seo-geo-audit-online-eec6451.json`；历史 `55c31eb` 干净点击/远端 E2E 锚点、`95b1add` 构建中断 / `6531ebc` 镜像事件已被后续部署覆盖 |
| 技术栈 | Next 16.4.2（App Router）+ React 19 + TS 5.7 + Tailwind 4 + better-sqlite3（WAL）+ node:test + Playwright |
| 运行形态 | 单进程 + 单库 SQLite；多实例前必须先做 `docs/PG迁移.md` |

目录地图：

```
src/app/            路由与页面（(site) 前台 / admin 后台 / api 路由）；只放路由，逻辑下沉 src/lib
src/lib/            纯逻辑与数据访问（queries.ts 是数据访问唯一入口）
src/proxy.ts        Next 16 中间件（CSP/nonce、/admin 闸门）；不要再建 middleware.ts，两者共存直接 build 失败
scripts/            验证、采集、回填、备份、dev 守护（见第 3 节）
tests/              node:test 单测（数量以 npm test 现场输出为准，勿写会过期的快照数字）
deploy/             服务器初始化、nginx、cron、部署后验收
docs/               规范、经验、待办、压测报告、功能地图 features/（见第 6 节）
data/zhxb.db        SQLite 主库（gitignore）
artifacts/          验证证据（gitignore；CI 以 artifact 形式保留 14 天）
```

> 并发提醒：本机常有多会话同时改这份工作树。**任何「当前状态」都现场复核**；提交只用明确路径 `git add -- <paths>`，禁止 `git add -A`。

---

## 2. 规则索引（先看规则再动手）

| 文件 | 作用 | 谁可改 |
|---|---|---|
| `AGENTS.md` | 七条铁律、内外循环契约、交付包格式、开工 5 问 | AI 可改（2026-11-10 已批准） |
| `constraints.json` | 机器可读约束。`trustLadder.stage` = **L1 抽样审（AI 自证放行）**；`block` 规则由 `scripts/check-constraints.mjs` 扫描 | **`rules` 数组只允许人类改**；`trustLadder` 段 AI 可改但须写明依据 |
| `docs/工程规范.md` | 目录约定、SQL / Server Action / 输入校验约定、测试分层、本地命令表 | AI |
| `docs/ci-suggestions.md` | 同类错误第 2 次出现时的「CI / 约束建议单」（条数现场用 `rg -c '^## #[0-9]+' docs/ci-suggestions.md` 核对，勿写会过期的快照），只追加 | AI 追加；规则落地由人类 |
| `docs/人工待办.md` | 依赖账号/资质/法务的事项（域名、ICP、联盟、VAPID、监控） | AI 更新文档；动作由人类执行 |
| `docs/features/` | 功能地图：按功能加载的最小上下文（入口/命令/不变量/已知坑） | AI 同步更新 |

当前 block 规则（`constraints.json`，勿绕）：

| id | 一句话 |
|---|---|
| `no-wasm-bm25` | FTS4 没有 `bm25()`，排序用 `matchinfo(t,'pcnalx')` 自算 |
| `no-new-sqljs-import` | 禁止新增 `sql.js` 引用，统一 `src/lib/db.ts`（better-sqlite3 + WAL） |
| `no-hardcoded-image-host` | 图床域名必须进 `src/lib/image-hosts.ts` 白名单（防 SSRF、防整页 400 破图） |
| `no-public-secret` | 密钥不得进 `NEXT_PUBLIC_*`（会被内联进客户端 bundle） |
| `no-new-cjx8-source`（warn） | cjx8 抓取源冻结，不再新增 |

manual 级（靠人守）：`no-dev-build-conflict`（dev 运行时禁 `next build`）、`no-module-level-mutable-cache`、`no-powershell-inline-dollar`。

放行判定（L1，AI 签字，四件套缺一不可）：

1. 全部步骤退出码为 0；
2. 证据包 `mode` 不得为 `only`、`ok=true`、`failed=0`；
3. `gitCommit` 锚点 == 提交后的 HEAD；
4. `.github/workflows/ci.yml` 与 `docker.yml` **两个都绿**。

> 只凭单个 job log、`--only` 局部结果或失败证据宣布放行 = 违规。证据落 `artifacts/`，命令原样写进交付包。

---

## 3. 环境与工具索引

绝对路径（都不在 PATH）：

- node：`C:\Users\Administrator\.workbuddy\binaries\node\versions\22.22.2-6\node.exe`（v22.22.2）
- git：`C:\Users\Administrator\.workbuddy\binaries\PortableGit\versions\1.3.0\cmd\git.exe`（2.55）
- 数据：`data/zhxb.db`（含 `-wal` / `-shm`）

npm scripts（按用途分组，完整表见 `package.json`）：

| 用途 | 命令 |
|---|---|
| 开工自检 | `verify:constraints`、`db:stats`（`--json` 给机器读） |
| 质量门 | `format:check` / `lint` / `typecheck` / `test` / `test:contract` |
| 构建与全量证据 | `build` → `verify` → `verify -- --full`（含 build + smoke + 契约） |
| 起服务 | `dev:safe`（推荐，WMI 常驻）、`dev:restart`、`dev:watch`（守护）、`dev`（裸起） |
| 冒烟/浏览器 | `smoke`、`scan:console`、`e2e`、`e2e:all`、`e2e:visual`、`e2e:update` |
| 压测 | `loadtest`、`soak -- --duration=180 --spawn` |
| 数据运维 | `db:backup`、`db:prune`、`activities:prune`（dry-run）/ `activities:prune:apply`（写库）、`db:reset`（危险） |
| 采集 | `worker:run`（可带源 id）、`probe:authors`（`import:comments` / `backfill:images` 已下线，见 `docs/上线清单.md`） |
| 联盟转链 | `affiliate:check`（先跑它看真实错误码）、`affiliate:backfill`、`affiliate:report` |
| SEO/巡检 | `seo:audit`、`links:relabel` |

关键脚本：

- `scripts/verify.mjs`：外循环入口，逐步 spawn 并落盘 `artifacts/verify-<ts>.{json,log}`；任一步非 0 即整体失败。
- `scripts/check-constraints.mjs`：扫 block 规则（只读 `trustLadder`，不判定阶段）。
- `scripts/check-docker.mjs`：校验 Dockerfile / compose 一致性，`--out` 落盘；本机无 docker，交给 CI。
- `scripts/check-test-imports.mjs`：测试直连 `../src/**` 的导入契约守卫——测试须注册 `tests/support/loader.mjs`，或整条相对 import 闭包写显式 `.ts` 后缀；防 `ERR_MODULE_NOT_FOUND` 回归。负测 `scripts/check-test-imports.negative.mjs`（6/6）随 `npm test` 与 CI 护栏元巡检执行。见 BUG经验录 46.8。
- `scripts/{dev-restart,start-dev,watch-dev,autostart-dev}.ps1`：dev 生命周期。**后台起服务必须用 `Invoke-CimMethod Win32_Process Create`**（`Start-Process` 起的子进程会随工具调用结束被回收）。
- `scripts/{backup,restore,backup-drill}.mjs`：在线备份 / 恢复 / 恢复演练。
- `scripts/auto-prune-activities.mjs` + `deploy/activities-prune-cron.sh`：每日 03:20 清「已发布（`is_active=1`）且超保留期（默认 90 天）」的过期活动；默认 dry-run、不写 `is_active`、在线备份 + 导出 + `ACTIVITIES_PRUNE_ENABLED=0` 急停。人工全量清理仍走 `scripts/prune-activities.mjs`（需人批准）。见 BUG经验录 26.1–26.7。**2026-11-23 产品口径变更**：`/huodong` 不再展示「已结束 / 存档」区，`getActivitiesWithState()` 只返回进行中活动；到期即时下线，物理删除仍由上述 cron 按保留期执行。
- `scripts/rotate-secrets.mjs`、`check-prod-config.mjs`、`check-security-headers.mjs`、`check-build-context.mjs`：上线前后自检。
- 存量回填脚本（`cjx8-detail-backfill` / `cjx8-image-backfill` 等）与两条回填 cron 已于 2026-11-12 下线（cjx8 收敛为官方 OpenAPI 单源）；详情回填仍可通过 `POST /api/worker/run` 的 `backfillDetail` / `backfillPostId(s)` 参数按需触发，图片随新采集入库。
- `deploy/verify-deployment.sh`：**部署后真机验收**（PASS/FAIL 必检 + TODO 待落地），在服务器上跑。

CI（`.github/workflows/`）：`ci.yml`（verify --full + `check-evidence.mjs` 放行证据门禁 + 证据上传）、`docker.yml`（干净 runner 构建 + 运行期验证）、`e2e.yml`、`soak.yml`、`codeql.yml`、`emergency.yml`（应急门禁）。**放行只看前两个**，这两个保持 push/PR 触发；其余四个为省免费额度已改为定时/手动：`e2e.yml` 每周一 06:00 UTC + `workflow_dispatch`（浏览器层用例由 `ci.yml` 的 verify --full 覆盖）、`emergency.yml` 每周一 06:30 UTC + `workflow_dispatch`（放行前手动跑一次留痕）、`soak.yml` 2026-11-29 起改为仅手动（原每周一 05:00 UTC 的 31 分钟压测是免费额度大头）、`codeql.yml` 仅手动。证据门禁机器校验 mode/failed/步骤集合/gitCommit 锚点，CI/Docker 双绿仍需外部查询（见 `check-evidence.mjs` 头部）。六个 workflow 均已加 `concurrency` 防并发覆盖（2026-11-16 扫描 M5），证据保留期统一 14 天。

Windows 侧红线：含中文的 `.ps1` 必须 UTF-8 **带 BOM**（否则 PowerShell 5 按 GBK 解析直接语法崩）；复杂命令一律落 `.ps1` 用 `-File` 执行，行内 `powershell -Command` 的 `$` 会被外层 shell 吃掉。

---

## 4. Git 仓库与推送

| 项 | 值 |
|---|---|
| 远端 | `https://github.com/ReverseAppleYogurt/xianbaoju.git`（**公开**，2026-12-01 用户指令切换；预检 247 条历史提交无真实密钥、无非 `.env.example` 的 `.env` 被提交；公开后 CI rerun `46596914006` attempt=2 实际跑 17 步全绿，确认私有仓库 200 分钟额度耗尽问题已解除） |
| 分支 | `master`（唯一长期分支，另有 dependabot 分支） |
| 凭据 | `C:\Users\Administrator\.git-credentials`（store 文件，含 classic PAT）。**禁止打印、禁止落盘、禁止提交**；仅在用户明确一次性授权时可读 |
| 完整手册 | 工作区 `C:\Users\Administrator\CodeBuddy\20261012125003\GIT_PUSH_PLAYBOOK.md` |

固定推送姿势（`-c` 只对本次命令生效，不写任何 config）：

```powershell
$env:GIT_TERMINAL_PROMPT = '0'; $env:GCM_INTERACTIVE = 'Never'
$opts = @('-c','http.version=HTTP/1.1','-c','credential.helper=','-c','credential.helper=store')
& $git -C $proj @opts push -u origin master
& $git -C $proj @opts push origin <tag>
```

- 网络时通时断（`Recv failure` / `Connection reset` / `Failed to connect` 是常态）：**循环重试 3–5 次、间隔 3–4 秒**，这是必需而非保险。
- 仓库未配 `user.*`，提交需 `-c user.name=show968 -c user.email=show968@qq.com`（不写 config）。
- tag 用时间命名（如 `2026-11-11T09-07-47`），附注 tag 需 `-a -F`，tag 与分支分别 push。
- 禁止：`--force` / 强推 master / `--amend` 他人提交 / rebase 已推送历史 / `--no-verify` / `git add -A`。
- 验收：`status -sb` 首行 `## master...origin/master` 无 `ahead`；本地 HEAD 与 `ls-remote refs/heads/master` 一致；tag **对象** SHA 与 `ls-remote` 一致（tag 对象 SHA ≠ 提交 SHA 属正常）。

---

## 5. 服务器与部署

细节与历史故障见工作区 `AGENTS.md`、`deploy/*`、`docs/上线清单.md`；此处只列接手必需项。

| 项 | 值 |
|---|---|
| 地址 | `43.143.21.3`（腾讯云轻量 Lighthouse，Ubuntu 22.04，hostname `VM-0-15-ubuntu`） |
| 登录 | `ssh -i C:\Users\Administrator\.ssh\1.pem ubuntu@43.143.21.3` — **root 直登被拒**，`ubuntu` 免密 `sudo`；已关闭口令登录，只剩 publickey |
| 私钥 | `C:\Users\Administrator\.ssh\1.pem`（RSA2048，`SHA256:CsaZFqlQTHe9r/U1NbVHRg2XE4HC9guJg7cNiOHO/Js`，已 icacls 收紧）。**勿打印内容** |
| 代码/编排 | `/srv/xianbaoju`（`docker compose --env-file .env.local`） |
| 容器 | 蓝绿双服务 `web`/`web-g` 分别监听 `127.0.0.1:3000`/`3001`，`ciying-web`/`ciying-web-g` 是容器名；active 端口以 `/var/lib/xianbaoju/bluegreen.active` 为准（38.5/40.4），前置 nginx 反代；`TRUST_PROXY=nginx`（compose 注入） |
| nginx | `/etc/nginx/sites-available/xianbaoju` → sites-enabled；改前先 `cp` 带时间戳备份 |
| 数据 | `/srv/xianbaoju/data/zhxb.db`；备份 `/srv/xianbaoju/backups/`（700:999） |
| cron | `/etc/cron.d/xianbaoju`：`*/5` 主采（非 cjx8）、`*` cjx8 官方 OpenAPI 快采、`*` health、`*` self-heal、`*/10` integrity、`15 5` docker prune。图片/详情回填 cron 已于 2026-11-12 下线（改按需 API 触发）。**两把独立 flock**：`worker-main.lock` / `worker-cjx8.lock`（共用一把会让快轮挤掉主轮，见 BUG经验录 16.1）；失败不再 `|| true` 吞掉（2026-11-16 扫描 H6）；另有独立 `/etc/cron.d/xianbaoju-activities`：每日 03:20 自动清理已发布过期活动（保留期 90 天，`ACTIVITIES_PRUNE_ENABLED=0` 急停），见 BUG经验录 26.4 |
| 密钥 | 全在 `/srv/xianbaoju/.env.local`（`ADMIN_PASSWORD` / `ADMIN_SECRET` / `USER_SECRET` / `WORKER_TOKEN` / `IMG_PROXY_SECRET` / `ADMIN_SESSION_EPOCH` …）。**只记位置，不记值**；权限必须 600 |
| 构建镜像源 | `.env.local` 含 `APT_MIRROR=mirrors.tencentyun.com`、`NPM_REGISTRY=https://registry.npmmirror.com`；不配则容器构建走官方源会卡 6+ 分钟（16.5） |

部署流程（服务器上没有交互式编辑器，按顺序执行）：

```bash
# 1) 本机传文件
scp -i C:\Users\Administrator\.ssh\1.pem <file> ubuntu@43.143.21.3:/tmp/xbj-deploy/
# 2) 服务器：先备份同名文件（源文件属主 root，ubuntu 直接写会被拒）
sudo mkdir -p /srv/xianbaoju/.deploy-backup/$(date +%Y%m%d-%H%M%S)
sudo install -D -m 644 /tmp/xbj-deploy/<file> /srv/xianbaoju/<path>
# 3) 后台构建（同步跑会被工具超时杀掉，约 90s～8min）
cd /srv/xianbaoju && sudo nohup docker compose --env-file .env.local up -d --build > /tmp/xbj-build.log 2>&1 &
# 4) 验收：蓝绿切流后按 active 端口探活，不要写死 3000（38.5/40.4）
ACTIVE=$(cat /var/lib/xianbaoju/bluegreen.active); PORT=${ACTIVE##*|}
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:$PORT/api/health
bash deploy/verify-deployment.sh
```

- **回滚** = 蓝绿部署失败时 `scheduled-deploy.sh` 自动回滚；成功后手工回退按 `docs/BUG经验录.md` 22.4 的序列（先恢复 `ciying-xianbao:rollback` tag 与代码备份、启动旧服务、健康确认后再切 upstream），不要只 `cp` 回去 rebuild——镜像 tag 固定 `latest` 会拿新 tag 启动旧服务。
- 只有改 `NEXT_PUBLIC_*` 才必须 rebuild，其余变量 `docker compose up -d` 重启即可。
- **nginx 模板已合并两个专用 location**（`/_next/static/`、`/api/img`，2026-11-12 起在仓库里，见 16.7）；历史坑：`/api/img/` 带尾斜杠会造成 301↔308 死循环、全站图片打不开，改 location 时保持无尾斜杠。
- 2026-11-11 已轮换 `ADMIN_PASSWORD`（32 位随机）、补 `IMG_PROXY_SECRET`、`ADMIN_SESSION_EPOCH=2` 吊销旧会话。
- 网络现状：**公网只开 80，443 未监听** → HSTS 无效、口令明文传输。上 HTTPS 是待办（见第 7 节 #1）。
- 域名 `xianbaoju.com` A 记录已指向该 IP；ICP 备案待办。
- `ciying-backup` 曾因镜像 HEALTHCHECK 探 3000 恒 unhealthy；已改为「30h 内有无新备份文件」判据（16.8），现为 healthy。
- **生产目录没有 `.git`**，是初始 tar + 增量上传；曾出现 `shortenTitle` 源码漂移（16.4）。找维护窗口改成 `git clone + checkout <tag>`。

---

## 6. 经验库索引（踩过的坑先查这里）

| 文档 | 内容 |
|---|---|
| `docs/BUG经验录.md` | **主力**。按根因分类，每条含现象→根因→修复→可复用规则；被证伪的假设标「❌ 已证伪」并留数据。章节：速查 6 条 / 一 假实现与调用方遗漏 / 二 测量方法错误 / 三 框架机制 / 四 性能反直觉 / 五 外部依赖与平台陷阱 / 六 数据正确性 / 七 工程流程与协作 / 八 改动后验证顺序 / 九 联盟转链 / 十 CSP 与 Trusted Types / 十一 Linux 配置必须 LF / 十二 边界缓解与 bug 扫描 / 十三 安全收口与并发交付 / 十四 SEO / GEO 多 agent 交付与外循环环境（14.1–14.10）/ 十五 工具链静默失败与文档工程（15.1–15.7，含待落地约束建议单）/ **十六 生产双通道采集与部署加固（16.1–16.10：分锁、超时与锁同层、单源隔离、源码漂移、镜像源、HTTP 下 CSP 升级、静态限流、静默失效、私钥路径、cjx8 字段实测）** / **十七 主题 / 上班模式状态分叉与无 JS 脱困（17.1–17.12，含产品定义纠偏、改前改后同命令证据、批复收口、截图回归、独立评审闭环与生产项落地）** / **十八 Trusted Types A/B 对照实验与证据门槛（18.1–18.9：对照组必须全绿、用例须走软导航、响应头证自变量、四锚点+日志锚行、判据脚本自检、逐失败块归因、PS5 正则坑、后台启动被拦改同步）** / **十九 2026-11-14 多轮交付复盘（19.1–19.8：远程脚本 stdin、cjx8 游标回退、compose pids 冲突、分级自愈开关、护栏假绿、tag 判重、文档漂移治理）** / **二十 2026-11-16/17 多 agent 扫描→修复→评审→部署与建议先核实（20.1–20.7：门禁 falsy 假绿、SSRF 逐跳测试入口与目标分离、蓝绿按 active 指针探活、切流验收单探测竞态、执行旧建议前先现场核实、远程 bash 两层解析）** / **二十一 2026-11-15 线上整库补齐、脏数据清理与 cjx8 评论回采（21.1–21.7：旧库缺源致内容少、FTS 触发器 cjk_tokens 阻 raw 写入、脏数据启发式清理、OpenAPI 无评论须回访详情页、URL 锚定正则防后缀仿冒、worker 分批回填、部署锚点与 HEAD 分离）** / **二十二 蓝绿无损部署、零中断验证与回滚证据（22.1–22.7：build 与切流分离、两个独立服务、service 标签残留、切流后回滚、静态门禁自检、故意失败包构造）** / **二十三 统计系统落地与三类「看起来对、实际没生效」（23.1–23.5：Next16 proxy 禁 runtime、SEED_DEMO 判 fresh 只看 posts、容器 DB_PATH 进宿主机 cron 须映射、两类假证据、哨兵退出码与多 agent 隔离评审）** / **二十四 前端「可见性」验收与单行频道栏（24.1–24.8：隐藏滚动条等于删可发现性、无头浏览器证明不了滚动条可见、渐隐末端留白、共享组件搬统计条、并发 CI 取消与队列复用、PS5 无 BOM 中文、Next16 CSS 在 chunks）** / **二十五 PV/UV 统计污染收口（25.1–25.11：先按 visitor_key 拆账、管理员会话豁免与验签同源、自家脚本 UA 清单、页面路由白名单与动态段取值校验、白名单双向覆盖、正则单点、测试数据清理、本机 dev 占 .next、并发提交连带、build 期文件必须进镜像）** / **二十六 已发布过期活动自动清理（26.1–26.7：映射 is_active、存档区语义、人工/自动分脚本、cron 路径映射、保留期与急停、护栏自证判红）** / **二十七 护栏门禁进 CI（27.1–27.9：负测全捕获、spawnSync 阻塞、gitignore、exit 不可证伪、变异动态定位、干净 checkout、夹具自证、并发在制品归属）** / **二十八 过期活动清理交付链与线上锚点纠偏（28.1–28.7：锚点按真实代码 blob 回填、祖先链判发版、授权先核对是否已修、蓝绿动态探针、PS→ssh 编码坑、跨夜核实+日志轮转）** / **二十九 统计污染画像、启动期复检反噬与终审三连击（29.1–29.x）** / **三十 全自审规则纠偏与全量 dry-run（30.1–30.7：ENABLED=0 语义、全量 dry-run 胜逐日观察、纯规则三类盲区、单字中文正则、远程诊断与 manifest 坑、verify PATH/临时文件）** / **三十一 安全门禁的信任根与多 agent 收尾（31.1–31.7：策略取基线版本、关键字 includes 不是校验、拒绝 base==HEAD 与全 0、白名单按 ls-files 枚举、PS 三连坑、评审独立与归档三重复核）** / **三十二 门禁误报修法、删文件连带损坏工具链与证据锚点跟提交走（32.1–32.7：白名单误伤生产必需文件、并发归档删本地 tool、部署 SHA 与远端最新 SHA 分账、真实数据打真实端点、quotepath 中文名误判）** / **三十三 统计细化与召回链路（33.1–33.10：一条迁移只加一列、catch 吞环境差异须双向断言、脚本纯 mjs 或进容器禁双实现、门禁约束目录语义、发链接用请求真实来源、UA 分不清就留空、UA-CH 仅 HTTPS 且 model 须清洗、文档数字从 artifacts 复制、比例断言独立建库）** / **三十四 信任根修复与审批消费（34.1–34.5：路径比对先关 core.quotepath 且在唯一出口关、审批登记了还须判定器消费且只认基线审批才不自批、信任根负测成对并覆盖审批机制、放行证据须含证据包四件套与 diff-scope.json）** / **三十五 git 失败定位与发布锚点 tag（35.1–35.5：全绿时不制造失败、是否需要 tag 的三判据、tag 按提交时间命名且 annotated 带 -c 身份、35.5：远端核对须全量 ls-remote 才有 ^{} 行）** / **三十六 ci.yml 信任根安全锚点（36.1–36.5：单点保护等于其它入口全开、审批先单独合并过全绿再改判定器、命名块 marker+同缩进键整块比对且 next 不带换行、成对负测覆盖不误伤且必须写在汇总前、本地 prettier 假绿用 cmd 重定向验真）** / **三十七 正则 \b 与连字符 + 判定器自批治理（37.1–37.4：\b 在连字符前失效、负测抓 bug 后先批后改不自批、A||B 判据逐项负测、先审批条目单独合并再改判定器）** / **三十八 15 步外循环、tag 补推与蓝绿部署收口（38.1–38.6：新增 verify 步骤须同步证据门禁与负测、tag 审计比 peeled commit、部署 .env 备份移出应用树、机器副本探测用真实 id、蓝绿 health 跟 active 端口）** / **三十九 v0.9.36 收口：备份演练、发布 tag 与构建卡死止损（39.1–39.6：备份复制后打开才算可恢复、发布/部署 tag 分账、GitHub 阻断致 node-gyp ep_poll、中止部署清四件事、verify tail 丢失败用例名）** / **四十 CI 全红但 steps=0：Actions 调度层拒绝与不可放行判据（40.1–40.6：秒级失败+runner 空属平台层、重跑换提交无法自救、线上磁盘版本≠容器版本、蓝绿按 active 端口探活、交接文档版本字段需现场复核）** / **四十一 平台全红期间的用户授权部署与验收口径边界（41.1–41.6：部署成功≠放行、DEPLOY_OK 与 verify-deployment RESULT 是两个门禁、排除 .env.example 防拒包、回滚靠 tag 不靠辅助 txt、并行改文档要落 git diff 证据）** / **四十二 建议单批量收口（42.1–42.9：快照要现场复核、执行/评审/监督分离、先批后改两提交、contract 真因是构建缺失+stderr 被吞、flake 修构造不修期望、GOLDEN_UPDATE 判据要区分可信主体、已验证无问题就不修、部署 OK 后补 .deploy-anchor）**/ **四十三 空库假红、证据锚点跟提交走与门禁记录被截断（43.1–43.9：空库 404 是数据问题不是代码问题、证据锚点必须跟提交走、记录产出物要自带形状自检、查进程用窄条件、空库基准不可归因就不动代码、存在性校验要覆盖所有同形路由、只读句柄挂 globalThis 且失败可观测、三关复核的标准是各自复跑）** |
| `docs/会话交接.md` | 早期会话流水（v0.9.13 及以前），含 23 条踩坑清单与取数策略。**已不是入口**，只作历史参考 |
| `docs/ci-suggestions.md` | 「同类错误复发 → 约束建议单」编号不连续（#1–#34、#36–#41，**无 #35**，勿把最大编号当条数；条数与范围现场用 `rg -c '^## #[0-9]+' docs/ci-suggestions.md` 核对），含待人类决策项（如 #19 CSP/Trusted Types、#22 文档锚点校验、#25 picomatch dev-only ReDoS、#31 校验器信任根需取基线版本、#32 `.ps1` 编码零自动化、#37 verify tail 丢失败用例名、#38 15 步注释漂移与两护栏接线、#39 判定器 CI 接线、#40 票据测试 1/16 假红 flake、#41 四领域扫描可信根盲区） |
| `docs/上线清单.md`、`上线就绪报告-20261109.md` | 上线验收表与外部依赖 |
| `docs/loadtest-*.md`、`soak-*.md` | 压测与稳定性实测数据 |
| 工作区 `GIT_PUSH_PLAYBOOK.md` | GitHub 推送 / 建仓 / 排障完整流程 |

必须背下来的 6 条（摘自 BUG经验录速查）：

1. 改了函数签名必须 grep 全部调用点（可选参数不会让 tsc 报错，是最危险的变更）。
2. 测量前先确认工具行为（`Invoke-WebRequest` 会自动解压并剥离 `Content-Encoding`）。
3. `noModule` 脚本现代浏览器不下载，别算进首屏 JS。
4. 先 `EXPLAIN QUERY PLAN` 再调 SQL（一次索引列序修正带来 12.8× 收益）。
5. Windows 上 `Start-Process` 起常驻服务一定挂，用 `Win32_Process.Create`。
6. 并行 agent 必须文件独占（并发写同一文件会产生互相覆盖的中间态）。

---

## 7. 未完成事项与风险（每条都附建议）

| # | 事项 | 建议 |
|---|---|---|
| 1 | **无 HTTPS（只开 80）**，后台口令明文传输；**ICP 备案进行中**（2026-11-12 用户确认） | 备案通过后立即上 443 + Let's Encrypt：nginx 加 `listen 443 ssl` 与 http→https 跳转，会话 cookie 恢复强制 Secure，约 30 分钟。备案期间**不做公网推广、不接联盟投放** |
| 2 | **联盟转链未真联调**（三家只跑过 dry-run，库内拼多多商品链接为 0） | 先 `npm run affiliate:check` 看真实 `code`/`desc`，通过后 `affiliate:backfill --limit 5` dry-run；需人类给 PID / AppKey（`docs/人工待办.md` 第 11 条） |
| 3 | ~~cjx8 上游合规风险~~ **用户 2026-11-11 确认已与所有者达成协议，完全合规** | 不再把授权当阻断项；官方 OpenAPI 单源每分钟 1 次（口径见 `docs/OPENAPI-CJX8.md`）、来源标注与后台一键撤下保留 |
| 4 | **本机无 docker**，镜像与 compose 只能在 CI 验证 | 保持 `docker.yml` 必绿作为放行条件；需本地调试时装 Docker Desktop 再跑 `scripts/check-docker.mjs` |
| 5 | **备份仍同机，异地未接** | `scripts/backup-drill.mjs` 已在线上跑通一次（`integrity=ok`），建议每月复跑并把输出存 `artifacts/`；异地备份接对象存储需账号 |
| 6 | **单实例内存态限流**，多实例前必须 PG + Redis | 有 `docs/PG迁移.md`；日增超 1 万或需水平扩容时再启动，勿提前重构 |
| 7 | **本机磁盘曾 0 字节可用**，导致 `write_to_file` 写空、外部命令静默失败（2026-11-12 实测） | 接手先 `Get-PSDrive C` 看剩余空间，低于 2GB 立即清理（`%TEMP%`、`.next`、旧 `artifacts/`、CrashDumps）；写完必须复核文件非空 |
| 8 | **生产目录无 `.git`、靠增量上传**，源码会漂移（16.4）；cjx8 详情页评论回访已停用（用户决定，21.7/3.1），`/post` 计数缺口对外确认中 | 现用 `.deploy-anchor` 记录 HEAD/tag/包 SHA 缓解；根治需维护窗口改 `git clone + checkout <tag>`。**禁止给 `backfillComments` 加 cron**（`docs/OPENAPI-CJX8.md:40`）；旧 `scripts/cjx8-comments.mjs` 已不存在 |
| 9 | **干净 runner 结果必须现场核对，不照抄历史快照** | 每次放行按第 2 节四件套：CI + Docker 双绿（E2E / Emergency 已改每周一 + 手动，放行前手动补跑留痕）、证据包 `mode` / `failed` / `gitCommit`、锚点一致；`dependabot` 的 `pull_request` 红色运行不计入判据（19.3 / 19.6） |
| 10 | ~~个人免费账户私有仓库只有 200 分钟/月 Actions 额度~~ **已解除（2026-12-01）** | 用户指令把仓库改为 public；预检 247 条提交无真实密钥/无关 `.env` 提交，切换后 CI rerun `46596914006` attempt=2 真实跑满 17 步并 success，不再是 `steps=0` 拒绝。触发面仍保持精简；公开仓库免费额度不等于无限并发，若排队仍严重再评估 Pro 或错峰推送 |

> 需要人类账号 / 资质 / 法务的动作汇总在 `docs/人工待办.md`。AI 不要代做实名、绑卡、验证码、生成推广链接、提现。

---

## 8. 维护规则（让这份文件不腐）

1. **何时更新**：服务器、域名、端口、目录、密钥位置、CI workflow、放行标准、主要脚本入口、新增/删除功能入口发生变化 → 同一次提交内更新本文件。
2. **怎么更新**：改值的同时改顶部「最后核对」日期；数字类信息写成「现场命令」而不是硬编码快照。
3. **不写什么**：不写密钥值 / PAT；不写会立刻过期的条数；不复制长篇分析（指路即可）。
4. **一致性检查**：改完跑 `npm run verify:constraints` 与 `npm run format:check`；文中链接指向的文件必须真实存在。
5. **接手自检**：第 0 节四条命令都能跑通才算「环境可用」；任一条失败按 `docs/BUG经验录.md` 对应章节排查，不要临场造轮子。
