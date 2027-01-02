# 接手快照（HANDOFF）

> **定位**：这是「当前现场」的唯一快照。只写会变化的事实与接手动作；教程、历史锚点、规则原文不复制到这里，避免两处漂移。
> **刷新**：`node scripts/handoff-status.mjs --write`　**校验**：`node scripts/handoff-status.mjs --check`（分支不一致 / HEAD 被重写 / 落后超过 20 个提交时非 0 退出）。
> **读法**：先跑 §0 核对现场，再看 §1 状态与 §2 在飞工作；规则以 `AGENTS.md` 与 `constraints.json` 为准，本文只做指针。

---

## 0. 三十秒核对（先跑，不要相信本文里的 SHA）

```powershell
# 本机 node / git 都不在 PATH，必须绝对路径
$node = 'C:\Users\Administrator\.workbuddy\binaries\node\versions\22.23.4-6\node.exe'
$git  = 'C:\Users\Administrator\.workbuddy\binaries\PortableGit\versions\1.3.0\cmd\git.exe'
$proj = 'C:\Users\Administrator\CodeBuddy\xianbaoju'

& $git -C $proj log -3 --oneline
& $git -C $proj status --porcelain=v1
& $node "$proj\scripts\handoff-status.mjs" --check
& $node "$proj\scripts\check-constraints.mjs"
& $node "$proj\scripts\experience-index.mjs" --check

# 线上真实锚点只认服务器文件（文档里的 SHA 都可能是历史快照）
ssh -i C:\Users\Administrator\.ssh\1.pem ubuntu@43.143.21.3 "cat /srv/xianbaoju/.deploy-anchor"
ssh -i C:\Users\Administrator\.ssh\1.pem ubuntu@43.143.21.3 "sudo -n tail -n 1 /var/lib/xianbaoju/scheduled-deploy.last; sudo -n cat /var/lib/xianbaoju/bluegreen.active"
```

判定顺序：**现场命令输出 > 本文 §1 > `docs/INDEX.md` 头部的历史锚点段**。三者冲突时以命令输出为准，并顺手 `--write` 刷新本文。

---

## 1. 当前现场（自动生成，勿手改）

<!-- HANDOFF:STATE:BEGIN -->
<!-- head=3bc3752 branch=HEAD generated=2027-01-02T08:35:23.596Z -->
- 采集时间：`2027-01-02T08:35:23.596Z`
- 采集时 HEAD：`3bc3752`（分支 `HEAD`，上游 `未设置`）
- 工作树：1 个改动（M docs/BUG经验录.md）
- 本地最新验证：未找到 `artifacts/verify-*.json`（可能尚未跑或不在本机）
- 最近提交：
  - `3bc3752` 2027-01-02 08:27:31 +0000 fix(deploy): 官方热销榜 TOP1 每日 07:00 QQ 推送缺失修复与 trusted Dockerfile / cron 目标永久护栏
  - `dd9ea16` 2027-01-02 07:22:29 +0000 feat(security): bot-shield 行为层自动识别拦截
  - `1572705` 2027-01-02 07:08:40 +0000 docs: experience-index 重生（bot-shield 功能地图入索引，177 章 / 71 条建议）
  - `382a271` 2027-01-02 07:01:30 +0000 feat(security): bot-shield 行为层自动识别拦截
  - `c91df88` 2027-01-02 14:38:50 +0800 chore(gate): 开工会话声明落盘为机器门禁——artifacts 任务目录必含 session-declaration.md 五字段（用户 2027-01-02「确保以后不再发生，就算换 AI 或者账号也一样」）
- 信任阶段：`L1` 抽样审（AI 自证放行）
- 线上锚点：本机不采集（需 SSH）；核对命令见 `docs/HANDOFF.md` §0。
<!-- HANDOFF:STATE:END -->

---

## 2. 在飞工作登记

> 规则：任何跨会话、跨模型的未完成工作都要登记在这里。完成后删除行，并在 §1 刷新；不要只留在会话上下文里。

| 工作线 | 位置 | 状态 | 接手前必须确认 |
| --- | --- | --- | --- |
| 物料广告点击归因 / 佣金链接 | `master` @ `66119c2`（2026-12-10，PR #23 合并；PR #26 `5d48900` 官方标记已并入） | 已上线：入口覆盖、`MAX_LINKS` P1、短链 `@昵称` 截断下沉到 `jd-union-pure` 并区分 path/query、`sceneId` 闸门；四路 workflow 全绿。淘宝联盟：27939 已批（2026-12-09 网关实测），物料广告位已启用（`TB_MATERIAL_ENABLED=1` + `TB_MATERIAL_METHOD=taobao.tbk.dg.material.optional.upgrade`，频道页品类筛选下真实渲染，`/link` token 302 到 uland）；正文同款转链不可行（27939 为关键词搜索型，无单商品直转）；2026-12-11：候选级 abort signal 修复 66119c2 已上线（CI/Docker/E2E/Security 四路绿，生产锚点=66119c2，health 200） | 京东 `sceneId=2` 已定策不用（经验第九十一章）；淘宝收益归因以阿里妈妈后台报表为准（待核对）；拼多多已于 2026-12-23 启用并回填 8970 条（第一百二十八~一百三十章已于 2026-12-23 并入 master） |
| 主线发布 | `master` @ `7319455`（2026-12-28 多角色待办八组收口，已部署生产，经验第 147 章） | 8 路 Reader + 8 组独立 Coder/Validator（24/24 契约 PASS，均做变异证伪并逐字节恢复）：频道订阅筛选透传、后台 platform/code 内容围栏、点击热力 SQL 全量聚合、评论多路落地页唯一归位、STAT_RETENTION_DAYS 空值回退 180 天与 cron 去 CRLF、备份压缩日志与演练混排审计、两条 QQ 日报 pending 5 分钟租约、#53 部署验收诊断与可证伪自检。同 SHA CI/Docker/E2E/Security/CD 五路全绿（CD `52216447763`），生产 `.deploy-anchor=7319455`、`active=ciying-web-g\|3001`、health 200、清 build cache 后磁盘 `15332M` | 回滚按 CD 手册；勿强推 master；`deploy/` 与 compose 不随 CD 上传，带外同步需备份+语法校验+`integrity-baseline`；本机 `test:contract` 因无 `.next/BUILD_ID` 红属已知前置构建缺失，放行以 CI 证据包 `mode=full/ok=true/failed=0/gitCommit=startedHead=endedHead=7319455` 与双绿为准 |
| 多角色续做待办（第 148 章） | `master` @ `936b505`（2026-12-28，7 组独立 Coder/Validator） | 8 路 Reader 分域盘点取 7 组文件独占修复（14 份契约 `--dir` 全 PASS，7 位独立 Validator 做移除修复→变红→逐字节恢复→复绿）：内容围栏 `\p{C}` 与后台 JSON/整数校验、SEO 只删 script 标签与详情页站点原点归一、统计 channels 排除 `ui_click`、时区 `TZ_OFFSET > SITE_TZ > UTC+8` 单一真值、删号清理 `user_oauth` 与回调自愈、评论手打 `[链接]` 转义与 `?url=` 中转页转链、validity-score cron 源路径与 digest 早退保护 running 租约/smoke SIGTERM 等待。本地 `npm test` 1092/1092、`check-guards` 19/19、`check-diff-scope --base HEAD~1` 22/22、`format/typecheck/lint/verify:constraints` 全绿；同 SHA `9acc181` CI `52249399740`（证据包 `artifacts/verify-20261228-073839.json` mode=full/ok=true/failed=0/16 步全 0）、Docker `52249399781`、E2E `52249399759`、Security `52249399739` 全绿；CD 首跑 `52249842788` 因瞬时 `FAIL CSP header missing` 回滚，指定 SHA 重跑 `52251243183` success（`DEPLOY_OK sha=9acc18178... window=16s active=ciying-web:3000`），生产 `.deploy-anchor=9acc181`、health 200，`DISK_PREFLY free=12GB min=12GB` 贴近阈值需留意；证据 `20261012125003/artifacts/backlog-20261228-b/` | 既有 `tests/jump.test.ts:260` 源码锁定与 SEO 组冲突已用「页内先归一 SITE_URL」消解，勿放宽既有断言；`deploy/validity-score-cron.sh` 与 `deploy/digest/send-digest.mjs` 改动不随 CD 上传，生产生效需带外同步（备份 + `bash -n`）；本机 `check-guards`/`check-diff-scope` PATH 需含 PortableGit `cmd`/`bin` |
| 多角色续做待办（第 149 章） | `master` @ `3a45f42` / `22393eb`（2026-12-28，8 路 Reader + 10 组独立 Coder/Validator） | 24 项候选缺陷取 10 组文件独占修复（28 份契约 `--dir` 全 PASS，10 位独立 Validator 做移除修复→断言变红→逐字节恢复 SHA256→复绿）：导入 `findNameProblem` / OAuth state `safeNext` / 西里尔同形字；首页分享归一 / Ranking 去 `_blank` / `/huodong` noindex；v11/v43 逐列 guard 与存量回填 / statCrawlers 去重；评论落地页 http→https 与回补映射 / 商店首页不耗转链预算；egress-guard 失败回滚 / logrotate LF / auto-prune 0600；prune 时区收敛 / 删号 CLI 清 `user_oauth`；推送停用通道不复活 / local 限流隔离 / `TimeoutError` 分类；cache 同步抛错清 in-flight / backfill-platform 注册 FTS 函数。本地 `npm test` 1112/1112（基线 1092 +20）、`format:check`/`typecheck`/`lint`/`verify:constraints`/`check-guards`/`check-test-imports`/`check-test-coverage`/`check-cd --self-test`/`experience-index --check` 全绿；同 SHA `22393eb` CI `52297621995` / Docker `52297622085` / E2E `52297622030` / Security `52297622144` / CD `52298151600` 五路全 success，证据包 `artifacts/verify-20261228-124427.json` mode=full/ok=true/failed=0/16 步全 0/双锚一致；生产 `.deploy-anchor=22393eb`、`active=ciying-web-g\|3001`、`/api/health` 200、磁盘 12G；证据 `20261012125003/artifacts/backlog-20261228-c/` | `deploy/egress-guard.sh`、`deploy/logrotate-xianbaoju`、`scripts/auto-prune-activities.mjs`、`scripts/prune*.mjs`、`scripts/delete-user-data.mjs`、`scripts/comment-links-backfill.mjs`、`scripts/backfill-platform.mjs` 不随 CD 上传，生产生效需维护窗口带外同步（备份 + `bash -n` + `docker compose config --quiet`）；Windows 侧 `findBash()` 需优先 `usr\bin\bash.exe` 以避免 `PortableGit\bin` Cygwin 版与 MSYS stub PATH 不兼容 |
| 多角色续做待办（第 152 章：今日真人 UV 口径） | `master` @ `fd33ec3` / `b16d479`（2026-12-29，5 路 Reader + 4 组独立 Coder/Validator） | 已上线：`uv_clean ≡ uv` 结构性恒等改为 day-level sticky 排除 + 高置信统计降噪（混合异常 / 单日≥50 页 / 空 UA / 同源爬虫池零点击）；`CRAWLER_UA_RE` 60→92 token、无头 UA 旁路 `Bot-Headless`、`PV_HUMAN_BURST_*` 短时突发补刀、`PV_HUMAN_UV_MODE=observe|off` 可回退；后台卡片加口径注记。本地 `npm test` 1128/1128、`check-diff-scope --base HEAD` 11/11、`format:check`/`typecheck`/`lint`/`verify:constraints`/`check-guards`/`check-test-imports`/`check-test-coverage` 全绿；4 位 Validator 变异证伪均逐字节恢复 SHA256；同 SHA `fd33ec3` CI `52500103471` / Docker `52500103456` / E2E `52500103483` / Security `52500103478` / CD `52500682782` 全 success，生产 `.deploy-anchor=fd33ec3`、`active=ciying-web-g\|3001`、`/api/health` 200；实测 `uv_clean 10589→8614`（−1975、−18.65%）；证据 `20261012125003/artifacts/uv-truth-20261229/` | 低密度轮换代理残留（美国为主）属已知残量，进一步压低需外部 IP 信誉/ASN 或产品级验证（不得触碰禁止按国家/IP 封禁红线；全站验证码对抓页爬虫无效、属负收益，见第 116/127 章）；`PV_HUMAN_*` / `PV_HUMAN_BURST_*` 在共享 NAT 下可能误伤，可用 `observe/off` 回退；历史 `stat_events.is_clean=1` 未回滚；既有 `statClickHeat` 时钟竞态已修夹具并记建议单 #59，机器守卫待人类决定 |
| CD 密钥降权 / R1 加固 | `master` 内的 `deploy/`、`.github/workflows/cd.yml`、`scripts/check-cd.mjs` | 已上线并纳入 trustFiles | 改动属信任根，先看 `constraints.json` 的 `trustRootApprovals` |
| QQ 群日报故障（2026-12-09） | 生产 `43.143.21.3`；17:00 Qmsg 优先 + OneBot 回退、19:00 OneBot 两条独立链路 | **代码已在 master**（`src/lib/qq-notify.ts` 最新 `b5daa4e7...`）；生产 active 容器 `discount-digest/send-discount-digest.mjs` 曾漂移旧版（sha256 前缀 `149f03d0`、无 OneBot 回退，证据 `artifacts/audit-global-20261211/onebot-fallback-drift-20261211.md`），本轮由 Root 同步为 `B5DC34AB...` 并 dry-run 验证；2026-12-23 03:25:52 QQ 服务端 `[KickedOffLine]` 致登录失效（12-05 19:59 曾发生一次）；同日扫码恢复后 `--force` 真发验收通过 `messageId=1432785583`；compose 加 `ACCOUNT=3068796784` 自动快速登录。19:00 此前已恢复（2026-12-10 00:02）。两者均不列为当前已授权代码阻断 | 历史故障读 `docs/BUG经验录.md` 第九十五章；接手先按 §0 SSH 核对 active 容器内脚本 hash/mtime、`ONEBOT_*`/`QMSG_*` 键名（不打印值）、当日日志与幂等键；19:00 补发必须 `DIGEST_SOURCE=manual`；不再要求用户提供 Qmsg key |
| 2026-12-30 境外访问闸门与 cjx8 优先去重 | `master` @ `d16b312`（`3e2ddef` 访问闸门开关、`b259960`+`d16b312` cjx8 去重） | 已上线：nginx geoip2 边缘屏蔽非 CN/HK/MO/TW、仅 12 个实测 GitHub runner `/32`、ACME 例外；后台 `/admin/geo-gate`（`data/geo-gate.json` 真值源 + 5s root 同步器落 nginx/fail2ban）；入库 cjx8 优先 + 生产清理 33 条历史重复（备份 718M gz、黑名单 `reason=cjx8-dedupe`、跨采集周期 0 回灌）。`b259960` 已由 CD 部署（`ok=1 window=116s active=ciying-web-g`）；`d16b312` CI/Docker/E2E 绿、CD 排队；`Security audit` 因 dev 依赖外部 advisory 红（零依赖变化） | 证据 `20261012125003/artifacts/{geo-block,geo-switch,dedupe-cjx8}-20261230/`；`.deploy-anchor` 仍 `3e2ddef`（anchor-sync 未完成）；active 容器名从 `/var/lib/xianbaoju/bluegreen.active` 取；经验第 153 章 |
| 2026-12-30 `Security audit` 外部 advisory 漂移根治（第 154 章） | `master` @ `7188ee8`（修复）+ `b9f4cb1`（#60 落地） | 根因：外部 advisory 库活输入与 commit 解耦 + #55 只移红点未分类 dev-only，同类第 5 次（#25/#42/#43/#54/本轮）。本轮用父包作用域 override 把三处 dev-only `minimatch` 11.x 升到 `^11.0.25`（锁 11.0.31、根 3.1.5 保留），全量与生产 `npm audit` 均 0；独立 Validator 变异证伪 pass=true。经验第 154 章（154.6）+ 建议单 #60；**#60 已批准并落地**（审批 `ea848d4`、落地 `b9f4cb1`；`check-audit-drift.mjs` 双判据 fail-closed + 负测 23 例、`security-audit.yml` 分类 step 收口、`trustFiles` 同步；同 SHA `b9f4cb1` 四路 workflow + CD 全 success） | 证据 `20261012125003/artifacts/security-audit-20261230/`；`ci.yml` PR 侧因 `CI_ANCHORS` 整块保护不走文件审批、本轮未改，仍严格全量审计（残量，如要 PR 侧降级须人类另批信任模型）；后续改 `check-audit-drift.mjs`/`security-audit.yml` 仍须 `trustRootApprovals` 覆盖；分类只降 dev-only 漂移为告警，不降 `audit-level`、生产依赖硬阻断不变 |
| 2027-01-01 全待办收口（第 184 章：183.5 残量 + #64–#69 + 第七轮扫描 + 线上残量） | 基线 `bc21568`（本轮提交见 §1 最新 SHA） | 4 路只读 Reader 分域盘点 + 7 组文件独占 Coder / 6 位独立 Validator（契约 14 份 `validate-agent-task.mjs --dir failed=0`，6 位 Validator 变异全红逐字节恢复 SHA256；B1 `/api/rank` 因与既有 `tests/api-contract.test.ts:247-252` 冲突 revert 并登记人类决策）。① 183.5：$xbj_seo_crawler 由 10 段扩至 36 段（Applebot 官方 applebot.json 24 段 + DuckDuckBot 官方实测 2 段），`deploy/xianbaoju-geo.conf` 与 `scripts/seo-geo-audit.mjs` 同步，生产带外备份+`nginx -t`+reload，公网 16 行 UA 矩阵 16/16、`seo-geo-audit` passed=56 failed=0；② 第七轮扫描修 6 项（affiliate boundedTransport 组合 signal、affiliate-store 5s 预算透传、rollupStatDay 事务、self-heal `--dry-run` 不写状态、stats-cron 注入三变量）；③ CI 建议单 #66 行为测试锚、#64 env-leak 收窄、#65 FTS 注册护栏、#69③ `check-test-coverage` 接入 ci.yml（均在 CI_ANCHORS 之外），`check-diff-scope --base HEAD` 13/13 pass；④ 线上核对锚点/容器/备份/锁健康，清理 1 个无引用孤儿锁 `xianbaoju-worker.lock`（备份 `.deploy-backup/20270101T131109Z-orphan-lock/`）。证据 `20261012125003/artifacts/backlog-all-20270101/` | 信任根判定器改动（#64 方案②自动收容、#65 trustFiles、#69 ①②④⑤⑥）需人类先批 `trustRootApprovals` 条目，审批草案见 `artifacts/backlog-all-20270101/approval-drafts.md`；B1 `/api/rank` 非法 window 400 与 `tests/api-contract.test.ts:247-252` 冲突，未改既有断言，待人类裁定 API 契约；`deploy/` 改动不随 CD 上传，生产生效需带外同步（备份+`bash -n`）；standby 容器不存在属蓝绿排空设计，cron 清单漂移勿重跑 `setup-server.sh` |
| 2027-01-01 第六轮全局工程管理扫描（第 180 章） | `master` @ `0a499f8`（24 文件 +1238/-102） | 已交付：`/search` FTS 窗口计数单查询（SQL 3800ms→2184ms）、comments LIKE 586ms→2-3ms（`idx_comments_status_time`+缓存）、suggestNames SEARCH、R1 非 ASCII 缓存 key 串读修复、价格到手语境、验证码退避 subject 改用户 id、push 端点/搜索 q/频道页兜底/feed 卸载清理/parseStamp/stripTags/health-cron fail-closed 等 20 项；4 组 Coder/Validator 变异证伪全红逐字节恢复；npm test 1346/1346；五路 workflow 同 SHA 全 success（CI `53092011781`/Docker `53092011826`/E2E `53092011796`/Security `53092011760`/CD `53092279636`）；生产锚点 `.deploy-anchor=0a499f8`（DEPLOYED_AT_UTC 2027-01-01T05:16:39Z，active=ciying-web:3000），health 200，容器补丁 grep 4/4 命中；经验第 180 章 + 建议单 #69；证据 `20261012125003/artifacts/scan-20270101/`（含 wait-runs/probe-after*/prod-verify*） | 注：0a499f8 经 Git Data API 推送（本地 09b8549 同 tree），HANDOFF §1 head=09b8549 属采集快照，现场以 §0 命令输出为准；门禁治理残留见 #69（#62 pretest 旁路、append-only `--` fail-open、check-diff-scope 夹具 2028、R1 审批漂移、setup-server cron、check-test-coverage 未接 CI）；数据层残量见第 180.7 节 |
| 2027-01-02 转链链接全库治理（第 187 章 + #72 护栏） | `master` @ `cde8b0e`（R1 代码 `ded5887` + 文档 `d16abf66`；R2 护栏 `cde8b0e` + 文档随本轮推送） | 已上线：转链链接全链路同类缺陷 19 项收口（候选归一化去重、写库单事务且空写零 SELECT、出站白名单读写同源 `safeRedirectHosts`、三路 429 动态 `Retry-After`、拼多多失败 `throw` 不缓存等）+ 永久护栏 `tests/affiliate-link-guard.test.ts`（A 语句锚 / B loader 路由行为 / C 自登记）；#72 `tests/tamper-assertion-guard.test.ts` 拦截固定与动态末位篡改，四处令牌篡改统一改为翻转签名首字符（修 base64url 末位填充位 1/N 假红）；本地 `npm test` pretest 257/257 + 1430/1430、`check-test-coverage` 139/139、`check-guards` 22/22、独立 Validator 变异证伪均逐字节恢复；远端五路与生产锚点见证据目录 `remote-runs-*.json` | 证据 `20261012125003/artifacts/affiliate-links-20270102/`；契约 `artifacts/agent-tasks/affiliate-links-20270102/`（12 份 done/validated）；本行为已完成记录，接手前按 §0 核对远端 HEAD 与生产锚点；§1 由干净 worktree 生成（主 checkout 仍为并发脏树） |
| 2027-01-02 行为层 bot-shield（第 188 章） | `master` @ `dd9ea169`（代码 `382a2714` + 索引 `15727053` + 清单位置修正 `dd9ea169`） | 已上线：`src/lib/bot-shield.ts` 双判定（forged_browser：`Chrome/\d`+`like Gecko` 却缺 `sec-fetch-mode`；doc_rate：真实页面路由 60s 滑窗 >60 次封 600s），豁免（AI_ALLOW 组 / 搜索引擎 token、local、ADMIN_ALLOWED_IPS）先于拦截，三态 `BOT_SHIELD_MODE` 默认 enforce，proxy 在 admin 闸门后接线 403+Retry-After+sec 事件；`tests/bot-shield.test.ts` 17 用例已登记 `package.json`（须位于 `tests/affiliate-link-guard.test.ts` 之前，否则 C1 自登记断言红）；五路全 success（CI `53265689677` / Docker `53265689726` / E2E `53265689684` / Security `53265689847` / CD `53266067956`）；生产锚点 `.deploy-anchor=dd9ea169`（DEPLOYED_AT_UTC 2027-01-02T07:36:33Z，active `ciying-web\|3000`，容器 `bot-shield.ts` sha256 `1cb62b1d…64cc95`，`BOT_SHIELD_*` 未设=默认 enforce）；线上 raw https 探针 10/10（伪造 403+Retry-After 60，真人/Googlebot/OAI-SearchBot/Safari/带 sec-fetch 均 200），高频第 61 次 403+Retry-After 600，24h `bot_shield_forged` 32 条 | 证据 `20261012125003/artifacts/bot-shield-20270102/`；契约 `artifacts/agent-tasks/bot-shield-20270102/`；残量：docHits/bans 进程内存态（多实例前需外置）、伪造 UA 带真放行 token 白拿豁免（与 nginx 口径一致）；第 188 章记 undici fetch 自动附 `sec-fetch-mode` 会假 200、高频探针勿用共用出口 IP（误封 `docker restart ciying-web` 清内存 bans） |

**当前阻断：无已授权代码阻断；以下仅待人工决策/动作，不在本轮授权范围**

- trustRootApprovals 已有 24 条（22 条至 `2027-12-31`、2 条至 `2027-06-30`，无 `2026-12-31` 到期项）；后续新增审批仍需人类拍板（本轮 #64/#65/#69 信任根部分审批草案见 `20261012125003/artifacts/backlog-all-20270101/approval-drafts.md`）；
- ci-suggestions #57/#58：已由人类批准（审批 `49fbf19`）并随 `88457db` 落地上线（CD `52198350137` success，`HOME_RETRY attempt=1 code=200`，`check-cd` 103/103），详见 BUG经验录第 146 章；#53 的 `verify-deployment.sh` 诊断增强已随 `7319455` 落地（统一备份入口 `deploy/backup-env.sh` 与 block 规则仍待人类决定）；
- 生产磁盘已由备份压缩与统一 7 份轮转根治（2026-12-28 `7319455` 上线后清 build cache 2.615GB，`free=15332M` ≈ 15.0GB > `MIN_FREE_GB=12`，7 份 `.db.gz` 均 0600，`ciying-backup` healthy）；#57/#58 已上线通过 CD `52198350137` 验收、17:00/19:00 日报 2026-12-27 均真发成功；仍待评估：standby 容器不存在与 `/var/lock` 11 处脚本/9 个陈旧锁文件迁移；
- 旧 worktree/分支破坏性清理；
- 服务器 `deploy/scheduled-deploy.sh` 已于 2026-12-28 同步为 `b9ee23e8...`（对应 `88457db`，备份 `.deploy-backup/20261228T004213Z/scheduled-deploy.sh`，`bash -n` 0、SHA256 与仓库一致），已完成；
- DNS rebinding connection-layer TOCTOU 修复；
- cron lock/status 文件迁移到 root-owned 目录的服务器侧落地确认（代码已在 master，见 `9498bcf`）；
- 17:00 日报已恢复验收：NapCat 扫码后 OneBot `online=true`（user `3068796784` / nickname `1号线报员`），2026-12-23 `--force` 真发成功 `channel=onebot messageId=1432785583`、已写幂等 `discount_digest:sent:2026-12-23`，立即重跑提示今日已发送跳过；`/srv/xianbaoju-napcat/compose.yaml` 已加 `ACCOUNT=3068796784`（备份 `.deploy-backup/20261223T060201Z-napcat-compose/`）支持重启自动快速登录，QQ 服务端 `KickedOffLine` 使 token 失效时仍需扫码一次。

---

## 3. 接手 SOP（≤30 分钟，照做即可开工）

目标：**只读记忆 + 经验索引 + 规则三处就能接手**，不需要理解任何一段历史会话。缺一步就先别改代码。

1. **核对现场**（约 2 分钟）：跑完 §0 的五条本地命令。`handoff-status --check` 与 `experience-index --check` 都必须 exit 0；非 0 说明快照或索引过期，先 `--write` 刷新再继续，不要拿旧快照当现状。
2. **加载三件入口**（约 8 分钟）：`docs/HANDOFF.md` §1/§2（现在在哪、谁在改什么）→ `AGENTS.md` 第 1–3 节 + `constraints.json` 的 `trustLadder` 与 `rules`（红线与放行口径）→ 项目记忆（`docs/INDEX.md` 第 6 节经验库索引 + IDE 记忆）。规则冲突时以 `constraints.json` 为准。
3. **按症状定位经验**（约 3 分钟）：在 `docs/EXPERIENCE-INDEX.md` §1 找到与本次任务同类的行，用 `rg -n "^## 六十六、" docs/BUG经验录.md` 跳到章首，**只读该章**；索引里的「章号缺口」是源文档本就没有该章，不是漏读。没有同类症状才翻 §2 目录。
4. **加载功能上下文**（约 5 分钟）：读 `docs/features/<name>.md` 与它列出的 `src/` 文件，改动点优先落在功能地图标注的位置（数据访问一律走 `src/lib/queries.ts`）。
5. **先跑受影响的最小集**（约 5 分钟）：`node node_modules/vitest/vitest.mjs run <相关测试>`，红就先修环境或确认是否为已知假红（§6 第 10 条），不要在全红基线上写新代码。
6. **收尾**（约 7 分钟）：`npm run verify -- --full` 落盘 `artifacts/` → `node scripts/handoff-status.mjs --write` 刷新 §1 → 只在 §2 登记/删除自己这条在飞工作 → 提交只 `git add -- <显式路径>`。

预算紧时按 §3 的时间表降级：

| 预算 | 读什么 | 目的 |
| --- | --- | --- |
| 10 分钟 | 本文 §0/§1/§2 + `AGENTS.md` 第 0–3 节 + 目标功能的 `docs/features/<name>.md` | 知道现场、红线、改哪里 |
| 30 分钟 | 上面 + `docs/EXPERIENCE-INDEX.md` 命中的那一章 + `docs/工程规范.md` + 目标模块的 `tests/*.test.ts` | 知道怎么改、怎么验 |
| 深挖 | `docs/BUG经验录.md`（按章号检索）、`docs/ci-suggestions.md`（按 `#N` 检索）、`docs/decision-ledger.md`（长任务账本模板） | 避免重复踩同类坑 |

`docs/INDEX.md` 仍是项目总索引（路径、环境、服务器、工具），但它的「当前治理锚点 / 最后核对」段是**历史快照**；现状只看本文 §1 与 §0 命令。

---

## 4. 规则与门禁（指针，不复制原文）

| 文件 | 管什么 | 谁可改 |
| --- | --- | --- |
| `AGENTS.md` | 七条铁律、内外循环契约、交付包格式 | AI 可改（人类已授权） |
| `constraints.json` | 机器可读 `block` 规则、`trustLadder`、`agentPathScope`、`trustRootApprovals` | `rules` 数组仅人类；AI 改 `trustLadder` 须写明依据 |
| `scripts/check-constraints.mjs` | 扫 `block` 规则；`--base` 模式下从基线取 `rules` 防「改规则自通过」 | 信任根，受 `trustRootApprovals` 约束 |
| `scripts/check-diff-scope.mjs` | 改动路径白名单 + 受保护文件逐字比对 | 信任根，改动需先有审批条目 |
| `scripts/check-docs-structure.mjs` | 经验录章号/小节号、建议单编号、`path:line` 与 `artifacts/` 引用 | 信任根 |
| `docs/ci-suggestions.md` | 同类错误第二次出现时的建议单，只追加 | AI 追加；规则落地由人类 |
| `docs/人工待办.md` | 依赖账号/资质/法务/决策的事项 | AI 更新文档，动作由人类执行 |
| `scripts/check-session-declaration.mjs` | 会话声明门禁（扫描 `artifacts/*-YYYYMMDD/session-declaration.md` 五字段，2027-01-02 起机器强制；规范见工作区 `AGENTS.md` §0、经验第 190 章） | 信任根；开工前写声明并跑其校验 |

新增门禁或修改信任根脚本的流程：**先在 `constraints.json` 的 `trustRootApprovals` 写入人类批准条目并单独提交 → 再改判定器**；禁止同一提交自批（见 2026-11/12 的审批链）。

---

## 5. 放行四件套（L1 抽样审，AI 签字）

1. 全部步骤退出码为 0（不是「大部分绿」）；
2. 证据包 `mode` 不得为 `only`、`ok=true`、`failed=0`；
3. 证据包 `gitCommit` == 提交后的 HEAD（`startedHead` / `endedHead` 双锚一致）；
4. `ci.yml` 与 `docker.yml` 两个 workflow 在同一 SHA 上都绿。

证据必须落在 `artifacts/`（gitignore，CI 以 artifact 保留），只贴 job log 或局部 `--only` 结果不算放行。生产部署后再用 `deploy/verify-deployment.sh` 做真机验收。

---

## 6. 反复踩过的坑（可直接迁移）

1. **Windows 行内命令吃变量**：`powershell -Command "...$x..."` 里的 `$` 会被外层吃掉；复杂命令一律写 `.ps1` 用 `-File` 执行。见 `BUG经验录` 第十五章。
2. **文档里的 SHA 会过期**：本轮 INDEX 写 `2d098e2`、实际 `b016793`。线上锚点只认 `.deploy-anchor`，任何快照都必须带采集时间与刷新命令。
3. **`verify --full` 的前置步骤会掩盖后续**：build/typecheck 红时 smoke/contract/e2e 显示 `-` 而不是失败；不能声称它们通过。
4. **CD 假绿**：锁冲突 `SKIP` 曾被当作 success。现在只认本次 `deploy-console.log` 与 `last/anchor/manifest/runner` 四 SHA 对齐。见第六十六章。
5. **部署包的换行与权限**：`git archive` 在 `core.autocrlf=true` 下产出 CRLF，`deploy/*.sh` 会报 `\r`；tar 覆盖会抹掉可执行位，必须 `chmod +x`。见第十一章。
6. **Docker 构建的镜像源**：Dockerfile 里硬编码国内 apt 源会让 GitHub runner 失败；用 `ARG` 默认官方源、生产用 env 覆盖。见 `ci-suggestions` 相关条目。
7. **证据在 `artifacts/` 但被 gitignore**：干净 runner 上不存在，必须从 Actions artifact 取回并落盘，不能凭本地文件声称 CI 证据。
8. **并发会话改同一工作树**：HEAD 持续漂移；提交只用 `git add -- <显式路径>`，禁止 `git add -A`；精确暂存前先 `git show HEAD:<file>` 逐行比对。见第十五章 15.7。
9. **构建期变量**：`NEXT_PUBLIC_*` 改后必须 rebuild；其余 env 改完 restart 即可。
10. **本机环境假失败**：C 盘不足或 `NODE_OPTIONS` 注入的 shim 会让 build 静默失败；先看 `Get-PSDrive C`，再清 `NODE_OPTIONS` 与 `TEMP`。

---

## 7. 目录与证据地图

| 位置 | 是什么 | 接手注意 |
| --- | --- | --- |
| `C:\Users\Administrator\CodeBuddy\xianbaoju` | 真实仓库（主项目） | 唯一改代码的地方；旧路径 `20261020143254`、`线报局` 是 junction |
| `src/lib/queries.ts` | 数据访问唯一入口 | 新查询先加这里，不要在页面里拼 SQL |
| `docs/features/` | 功能地图（按功能加载最小上下文） | 改功能前先读对应文件 |
| `docs/EXPERIENCE-INDEX.md` | 症状 → 章节目录、建议单与功能地图索引（自动生成） | 只看对应章；新增经验后跑 `node scripts/experience-index.mjs --write`，手改会被 `--check` 判红 |
| `artifacts/` | 本地验证/部署证据（gitignore） | 不作为提交内容；CI 证据用 Actions artifact |
| `C:\Users\Administrator\CodeBuddy\20261012125003` | 临时脚本区（本机排查脚本/截图） | 不是项目；地图与清理规则见该目录 `README.md` |
| `C:\Users\Administrator\CodeBuddy\20261012125003\xbj-r1-worktree` | 历史 git worktree | 只读参考，不要在这里提交 |

主项目目录的完整说明仍在 `docs/INDEX.md` 第 1 节；本文不重复，避免漂移。

---

## 8. 维护协议（防止本文再次腐坏）

- **何时刷新**：部署成功或失败后、切换分支后、开/关一条在飞工作后、CI 门禁增删后、发现 §1 与现场不符时。
- **怎么刷新**：`node scripts/handoff-status.mjs --write` 只更新 §1 的状态区块；§2 的在飞工作由人/AI 手写，必须写「状态 + 阻断 + 接手须知」。
- **怎么校验**：`node scripts/handoff-status.mjs --check` 返回 0 才算新鲜；分支不一致、HEAD 被重写、落后超过 20 个提交都会非 0。
- **禁止**：把规则原文、教程、历史锚点搬进本文；写没有命令或证据支撑的「已修复 / 已上线」；只改 §1 而不更新 §2（或反之）。
- **提交**：`docs/HANDOFF.md` 与 `scripts/handoff-status.mjs` 应作为同一治理提交；本文不是信任根，不需要 `trustRootApprovals`，但改动 `§4` 的指针时要同步核对被指向的文件是否仍存在。`scripts/experience-index.mjs` 与生成的 `docs/EXPERIENCE-INDEX.md` 同理必须同提交；经验录新增/改动章节后先 `--write` 再提交，否则 `--check` 会在接手时判红。
