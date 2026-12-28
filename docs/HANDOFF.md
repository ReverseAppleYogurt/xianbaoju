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
<!-- head=88457db branch=master generated=2026-12-28T01:04:47.154Z -->
- 采集时间：`2026-12-28T01:04:47.154Z`
- 采集时 HEAD：`88457db`（分支 `master`，上游 `origin/master`，ahead 1 / behind 0）
- 工作树：2 个改动（M docs/BUG经验录.md、 M docs/ci-suggestions.md）
- 本地最新验证：`artifacts/verify-20261227-200137.json` mode=`full` ok=`false` commit=无锚点（环境失败？）；失败步骤：build-context(1)、build(1)
- 最近提交：
  - `88457db` 2026-12-28 00:40:00 +0000 fix(cd): 落地 #57/#58 健康探针重试与磁盘预算兜底，合并经验 141-146 审批 49fbf19 先行；scheduled-deploy.sh 加 home 探针 3 次有界重试与 DISK_LOW 备份压缩兜底（0600/999:999、排除最新/用户删除回滚/5 分钟内文件、不降 MIN_FREE_GB）；check-cd.mjs 补 4 断言与 10 负测（103/103）；新增回归测试；docs 分支 141-144 升序并入 master 并追加第 146 章。
  - `49fbf19` 2026-12-28 08:01:45 +0800 approve: #57/#58 trust root changes for scheduled-deploy and check-cd
  - `eae7892` 2026-12-27 22:14:59 +0800 docs(handoff): 刷新 2026-12-27 CD 磁盘根治与上线锚点
  - `aa47ee4` 2026-12-27 21:53:38 +0800 fix(cd): 根治备份磁盘增长导致的磁盘预检复发并收口待办
  - `4cb4ea8` 2026-12-27 20:04:29 +0800 feat(traffic): improve organic discovery, share cards and crawl budget
- 最近部署证据：`artifacts/deploy-online-health-20261207.txt`、`artifacts/deploy-identity-verify-20261207.txt`、`artifacts/deploy-sudo-diagnose-20261207.txt`
- 信任阶段：`L1` 抽样审（AI 自证放行）
- 线上锚点：本机不采集（需 SSH）；核对命令见 `docs/HANDOFF.md` §0。
<!-- HANDOFF:STATE:END -->

---

## 2. 在飞工作登记

> 规则：任何跨会话、跨模型的未完成工作都要登记在这里。完成后删除行，并在 §1 刷新；不要只留在会话上下文里。

| 工作线 | 位置 | 状态 | 接手前必须确认 |
| --- | --- | --- | --- |
| 物料广告点击归因 / 佣金链接 | `master` @ `66119c2`（2026-12-10，PR #23 合并；PR #26 `5d48900` 官方标记已并入） | 已上线：入口覆盖、`MAX_LINKS` P1、短链 `@昵称` 截断下沉到 `jd-union-pure` 并区分 path/query、`sceneId` 闸门；四路 workflow 全绿。淘宝联盟：27939 已批（2026-12-09 网关实测），物料广告位已启用（`TB_MATERIAL_ENABLED=1` + `TB_MATERIAL_METHOD=taobao.tbk.dg.material.optional.upgrade`，频道页品类筛选下真实渲染，`/link` token 302 到 uland）；正文同款转链不可行（27939 为关键词搜索型，无单商品直转）；2026-12-11：候选级 abort signal 修复 66119c2 已上线（CI/Docker/E2E/Security 四路绿，生产锚点=66119c2，health 200） | 京东 `sceneId=2` 已定策不用（经验第九十一章）；淘宝收益归因以阿里妈妈后台报表为准（待核对）；拼多多已于 2026-12-23 启用并回填 8970 条（第一百二十八~一百三十章已于 2026-12-23 并入 master） |
| 主线发布 | `master` @ `9df6243`（2026-12-25 分享栏与扫码进群，已部署生产；本轮追加 139/140 经验章与 9 组缺陷修复待提交） | 2026-12-26 多角色待办续做：8 路 Reader 扫描 + 9 组独立 Coder/Validator（实现与校验分离，契约 26/26 PASS）；代码修复覆盖后台 `purgeDemoAction` 幂等/建帖输入校验/收藏帖存在性、登录安全 `next` 回跳、页脚扫码进群入口、四处频道色 `safeColor`、JD/PDD 限流有界等槽、淘宝抓页整轮 deadline 组合、备份轮转白名单与隐私披露 7 份/7 天、soak/rotate/restore/e2e-server 数据残留与 fail-closed、三条日报原子占位租约与异常释放；经验录 139/140 章已按 append-only 并入 master（132 章 / 56 条建议）；ci-suggestions 追加 #57（CD reload 瞬态 home=000，交人）。生产当前锚点 `9df6243`（`DEPLOYED_AT_UTC=2026-12-25T09:25:45Z`）、active=`ciying-web-g\|3001`、health 200，磁盘 11GiB 低于 CD `MIN_FREE_GB=12` | 回滚按 CD 手册；勿强推 master；本轮 deploy/ 改动不随 CD 自动上传，需人工同步服务器；本地 `verify --full` 的 `format` 红系 Windows `core.autocrlf` CRLF 与 `.prettierrc.json` `endOfLine: lf` 冲突（CI Linux LF 绿），`build` 本机沙箱 finalization 静默退出 1；放行以 CI/Docker 同 SHA 双绿与 `.deploy-anchor` 为准，接手先按 §0 SSH 核对 |
| CD 密钥降权 / R1 加固 | `master` 内的 `deploy/`、`.github/workflows/cd.yml`、`scripts/check-cd.mjs` | 已上线并纳入 trustFiles | 改动属信任根，先看 `constraints.json` 的 `trustRootApprovals` |
| QQ 群日报故障（2026-12-09） | 生产 `43.143.21.3`；17:00 Qmsg 优先 + OneBot 回退、19:00 OneBot 两条独立链路 | **代码已在 master**（`src/lib/qq-notify.ts` 最新 `b5daa4e7...`）；生产 active 容器 `discount-digest/send-discount-digest.mjs` 曾漂移旧版（sha256 前缀 `149f03d0`、无 OneBot 回退，证据 `artifacts/audit-global-20261211/onebot-fallback-drift-20261211.md`），本轮由 Root 同步为 `B5DC34AB...` 并 dry-run 验证；2026-12-23 03:25:52 QQ 服务端 `[KickedOffLine]` 致登录失效（12-05 19:59 曾发生一次）；同日扫码恢复后 `--force` 真发验收通过 `messageId=1432785583`；compose 加 `ACCOUNT=3068796784` 自动快速登录。19:00 此前已恢复（2026-12-10 00:02）。两者均不列为当前已授权代码阻断 | 历史故障读 `docs/BUG经验录.md` 第九十五章；接手先按 §0 SSH 核对 active 容器内脚本 hash/mtime、`ONEBOT_*`/`QMSG_*` 键名（不打印值）、当日日志与幂等键；19:00 补发必须 `DIGEST_SOURCE=manual`；不再要求用户提供 Qmsg key |

**当前阻断：无已授权代码阻断；以下仅待人工决策/动作，不在本轮授权范围**

- trustRootApprovals 已有 18 条（16 条至 `2027-12-31`、2 条至 `2027-06-30`，无 `2026-12-31` 到期项）；后续新增审批仍需人类拍板；
- ci-suggestions #57/#58：已由人类批准（审批 `49fbf19`）并随 `88457db` 落地上线（CD `52198350137` success，`HOME_RETRY attempt=1 code=200`，`check-cd` 103/103），详见 BUG经验录第 146 章；
- 生产磁盘已由备份压缩与统一 7 份轮转根治（2026-12-28 `88457db` 上线后清 build cache 5.393GB，`free=15849M` ≈ 15.5GB > `MIN_FREE_GB=12`，7 份 `.db.gz` 均 0600，`ciying-backup` healthy）；#57/#58 已上线通过 CD `52198350137` 验收、17:00/19:00 日报 2026-12-27 均真发成功；仍待评估：standby 容器不存在与 `/var/lock` 11 处脚本/9 个陈旧锁文件迁移；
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
