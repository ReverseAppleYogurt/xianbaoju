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
<!-- head=e65d8af branch=master generated=2026-12-16T12:01:21.965Z -->
- 采集时间：`2026-12-16T12:01:21.965Z`
- 采集时 HEAD：`e65d8af`（分支 `master`，上游 `origin/master`，ahead 0 / behind 0）
- 工作树：0 个改动（干净）
- 本地最新验证：`artifacts/verify-20261214-235054.json` mode=`full` ok=`false` commit=`ae007da`；失败步骤：format(1)、build(1)
- 最近提交：
  - `e65d8af` 2026-12-16 19:53:25 +0800 docs(experience): ch121 global audit, perf index fix and governance inventory
  - `a04306c` 2026-12-16 19:50:38 +0800 Merge branch 'docs/exp118-monetizable-rank-20261215' into docs/exp118-120-merge-20261216
  - `7232347` 2026-12-16 19:49:12 +0800 Merge branch 'docs/exp120-affiliate-revenue-20261216' into docs/exp118-120-merge-20261216
  - `bc0c678` 2026-12-16 19:47:30 +0800 fix(audit): monetizable index perf, feed state/cursor, host allowlist, admin hardening
  - `59bde7b` 2026-12-16 18:10:30 +0800 feat(feed): monetizable-first default ranking and SSE parity
- 最近部署证据：`artifacts/deploy-online-health-20261207.txt`、`artifacts/deploy-identity-verify-20261207.txt`、`artifacts/deploy-sudo-diagnose-20261207.txt`
- 信任阶段：`L1` 抽样审（AI 自证放行）
- 线上锚点：本机不采集（需 SSH）；核对命令见 `docs/HANDOFF.md` §0。
<!-- HANDOFF:STATE:END -->

---

## 2. 在飞工作登记

> 规则：任何跨会话、跨模型的未完成工作都要登记在这里。完成后删除行，并在 §1 刷新；不要只留在会话上下文里。

| 工作线 | 位置 | 状态 | 接手前必须确认 |
| --- | --- | --- | --- |
| 物料广告点击归因 / 佣金链接 | `master` @ `66119c2`（2026-12-10，PR #23 合并；PR #26 `5d48900` 官方标记已并入） | 已上线：入口覆盖、`MAX_LINKS` P1、短链 `@昵称` 截断下沉到 `jd-union-pure` 并区分 path/query、`sceneId` 闸门；四路 workflow 全绿。淘宝联盟：27939 已批（2026-12-09 网关实测），物料广告位已启用（`TB_MATERIAL_ENABLED=1` + `TB_MATERIAL_METHOD=taobao.tbk.dg.material.optional.upgrade`，频道页品类筛选下真实渲染，`/link` token 302 到 uland）；正文同款转链不可行（27939 为关键词搜索型，无单商品直转）；2026-12-11：候选级 abort signal 修复 66119c2 已上线（CI/Docker/E2E/Security 四路绿，生产锚点=66119c2，health 200） | 京东 `sceneId=2` 已定策不用（经验第九十一章）；淘宝收益归因以阿里妈妈后台报表为准（待核对）；拼多多仍未启用 |
| 主线发布 | 线上锚点以 §0 的 `.deploy-anchor` / `scheduled-deploy.last` / `bluegreen.active` 现场输出为准（本文不再写死 SHA） | `master` 推进到 `66119c2`（PR #23 合并）；切流与健康状态只认 §0 现场命令输出 | 回滚按 CD 手册；勿强推 master |
| CD 密钥降权 / R1 加固 | `master` 内的 `deploy/`、`.github/workflows/cd.yml`、`scripts/check-cd.mjs` | 已上线并纳入 trustFiles | 改动属信任根，先看 `constraints.json` 的 `trustRootApprovals` |
| QQ 群日报故障（2026-12-09） | 生产 `43.143.21.3`；17:00 Qmsg 优先 + OneBot 回退、19:00 OneBot 两条独立链路 | **19:00 已恢复（2026-12-10 00:02）**：NapCat `3000` 已监听，web 容器 TCP `ONEBOT_TCP_OPEN`，带 token 的 `get_status` 为 `status=ok/online=true`，dry-run 正常。**17:00 回退代码已实现（2026-12-10，未提交未部署）**：Qmsg 仍保留并优先使用，但缺配置/失败自动回退 OneBot；生产 `.env.local` 仍缺 `QMSG_*`（历史状态，2026-12-10 复核 0 命中），但 `ONEBOT_*` 已存在，不再因缺 Qmsg key 阻断 | 历史故障读 `docs/BUG经验录.md` 第九十五章；19:00 补发必须 `DIGEST_SOURCE=manual`；17:00 待部署后用 dry-run / `--force` / 立即重跑验收，不再要求用户提供 Qmsg key |

**当前阻断：17:00 回退代码待部署验收（2026-12-10 核对：`/srv/xianbaoju/.env.local` 中 `QMSG_*` 仍缺（历史状态，只查变量名未读值），但 `ONEBOT_*` 已存在；19:00 OneBot 已恢复；历史部署链四路全绿并已上线，不含本次回退改动，线上锚点按 §0 现场核对）**

- 同 SHA 工作流（历史锚点，2026-12-09 采集）：CI `48322706818`、Docker `48322706943`、E2E `48322706788`、CD `48323279862` 均 success；CD `14:23:38Z` 触发，生产 `14:32:20Z` 切流完成。
- CI 证据包：`5c19af8` 的 `artifacts/verify-ci-5c19af8.json`（`mode=full`、`ok=true`、`failed=0`、16/16 步 exit=0）保留作代码版本证据；其后的纯文档与索引脚本提交远端四路 success，本地 `experience-index --check`、`check-docs-structure`、prettier、`check-diff-scope` 当时全过（2026-12-09 历史结论；当前 `check-docs-structure` 因本机缺 `artifacts/verify-ci-d4f7027.zip` 为存量假红，见 `docs/ci-suggestions.md:923`）。
- 生产证据（2026-12-09T14:32Z 采集）：`.deploy-anchor` 的 HEAD 与 `SOURCE=cd-<sha>` 同源，`scheduled-deploy.last ok=1 window=130s active=ciying-web-g`，`bluegreen.active=ciying-web-g|3001`，`127.0.0.1:3001/api/health` 与 `https://xianbaoju.com/api/health` 均 200；具体 SHA 以 §0 现场输出为准。
- 本轮上线链：`f6fd700`（首版）→ `15cf5df`（v0.9.38 发布提交，带上 `cc1e905` 的代码）→ `7ada481`（`@昵称` 截断统一）→ `5c19af8`（按 path/query 结构区分合法 `@`）→ `ab6a1ab`（经验第九十三章）→ 后续文档提交（经验索引症状入口）。多次都因 CD 只看末次提交而需要非文档提交才能部署，已在 `docs/ci-suggestions.md` #52 记二次复发。
- 本地 `next build` 异常仍未定性，但干净 runner 的 CI/Docker 已用同一 SHA 全绿；本地失败不作为放行阻断，也不写成“本地全绿”。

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
