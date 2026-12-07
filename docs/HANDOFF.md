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

# 线上真实锚点只认服务器文件（文档里的 SHA 都可能是历史快照）
ssh -i C:\Users\Administrator\.ssh\1.pem ubuntu@43.143.21.3 "cat /srv/xianbaoju/.deploy-anchor"
ssh -i C:\Users\Administrator\.ssh\1.pem ubuntu@43.143.21.3 "sudo -n tail -n 1 /var/lib/xianbaoju/scheduled-deploy.last; sudo -n cat /var/lib/xianbaoju/bluegreen.active"
```

判定顺序：**现场命令输出 > 本文 §1 > `docs/INDEX.md` 头部的历史锚点段**。三者冲突时以命令输出为准，并顺手 `--write` 刷新本文。

---

## 1. 当前现场（自动生成，勿手改）

<!-- HANDOFF:STATE:BEGIN -->
<!-- head=a964f3e branch=feat/material-click-attribution generated=2026-12-07T15:34:25.933Z -->
- 采集时间：`2026-12-07T15:34:25.933Z`
- HEAD：`a964f3e`（分支 `feat/material-click-attribution`，上游 `origin/feat/material-click-attribution`，ahead 4 / behind 0）
- 工作树：18 个改动（M docs/BUG经验录.md、MM docs/INDEX.md、 M docs/ci-suggestions.md、 M scripts/affiliate-backfill.mjs、 M src/app/api/auth/[provider]/callback/route.ts、 M src/lib/affiliate.ts、 M src/lib/ingest.ts、 M src/lib/jd-union-pure.ts …）
- 本地最新验证：`artifacts/verify-20261207-233315.json` mode=`full` ok=`false`；失败步骤：build-context(1)、constraints(1)、theme-guard(1)、theme-guard-negative(1)、prod-config(1)、format(1)、lint(1)、typecheck(1)、test(1)、build(1)
- 最近提交：
  - `a964f3e` 2026-12-07 23:19:55 +0800 docs(handoff): 修正在飞工作状态并排除快照自身
  - `7206007` 2026-12-07 23:19:00 +0800 docs(handoff): 刷新提交后的现场状态区块
  - `83c3f02` 2026-12-07 23:18:48 +0800 docs(handoff): 增加可刷新的接手快照与现场校验脚本
  - `0a30d39` 2026-12-07 22:04:19 +0800 fix(affiliate): 隔离 stat 依赖以满足测试导入契约
  - `154c8e1` 2026-12-07 21:48:58 +0800 feat(affiliate): 增加物料广告点击归因并收严 /link 白名单
- 最近部署证据：`artifacts/deploy-online-health-20261207.txt`、`artifacts/deploy-identity-verify-20261207.txt`、`artifacts/deploy-sudo-diagnose-20261207.txt`
- 信任阶段：`L1` 抽样审（AI 自证放行）
- 线上锚点：本机不采集（需 SSH）；核对命令见 `docs/HANDOFF.md` §0。
<!-- HANDOFF:STATE:END -->

---

## 2. 在飞工作登记

> 规则：任何跨会话、跨模型的未完成工作都要登记在这里。完成后删除行，并在 §1 刷新；不要只留在会话上下文里。

| 工作线 | 位置 | 状态 | 接手前必须确认 |
| --- | --- | --- | --- |
| 物料广告点击归因 | 分支 `feat/material-click-attribution` | 开发中，**本地验证红** | 先读下面「当前阻断」，不要覆盖未提交改动 |
| 主线发布 | `master` → 线上 `.deploy-anchor` | 线上运行 `b016793`（2026-12-07T13:42Z 部署） | 部署前比对每次部署的触发 SHA |
| CD 密钥降权 / R1 加固 | `master` 内的 `deploy/`、`.github/workflows/cd.yml`、`scripts/check-cd.mjs` | 已上线并纳入 trustFiles | 改动属信任根，先看 `constraints.json` 的 `trustRootApprovals` |

**当前阻断：无（上一轮 21:37 的失败已由 `0a30d39` 修复，待全量复验）**

- 上一轮证据 `artifacts/verify-20261207-213505.json` 的 `gitCommit=6395f64`，早于修复提交 `0a30d39`（22:04）。失败是 `material-click.ts` 静态 import `stat.ts`（测试导入契约）与中间态依赖类型不匹配，**不是当前代码**。
- `0a30d39` 已把写库依赖拆到 `src/lib/material-click.server.ts`，纯模块只依赖 `stat-collect.ts`。2026-12-07 复核：`tsc --noEmit`、`tests/material-click.test.ts`（4/4）、`tests/test-import-contract.test.ts`、`scripts/check-test-imports.mjs` 全部 exit 0（证据 `artifacts/_r2_exits.txt` 与 `_r2_*.txt`）。
- 仍需用当前树跑 `verify --full` 才能声明全量绿；`build` 红会跳过 smoke / contract / e2e，不能互相替代。
- 未提交改动共 14 个文件：`docs/BUG经验录.md`、`docs/INDEX.md`、`docs/ci-suggestions.md`、`scripts/affiliate-backfill.mjs`、`src/lib/{affiliate,ingest,jd-union-pure,jd-union,openapi-parse}.ts`、`tests/{affiliate-backfill-coverage,affiliate,jd-union,openapi-parse}.test.ts`、`tests/support/affiliate-backfill-mock.mjs`。本轮的 `scripts/handoff-status.mjs` 与 `docs/HANDOFF.md` 已随 `83c3f02` / `7206007` 提交，不在上面清单里。
- 已提交但**未推送**：`0a30d39`、`83c3f02`、`7206007`、`a964f3e`；`154c8e1`（物料广告点击归因 + 收严 `/link` 白名单）已在远端。本地领先 `origin/feat/material-click-attribution` 4 个提交。
- 另有一条**已确认但未落地的观察**：`docs/INDEX.md` 头部记录线上锚点是 `2d098e2`，实际服务器 `.deploy-anchor` 是 `b016793`。这正是本文存在的理由——历史锚点段只作审计，不作现状。

---

## 3. 按时间预算阅读

| 预算 | 读什么 | 目的 |
| --- | --- | --- |
| 10 分钟 | 本文 → `AGENTS.md` 第 0–3 节 → `constraints.json` 的 `trustLadder` 与 `rules` → 目标功能的 `docs/features/<name>.md` | 知道现场、红线、改哪里 |
| 30 分钟 | 上面 + `docs/工程规范.md` + 目标模块的 `tests/*.test.ts` + `docs/BUG经验录.md` 对应章 | 知道怎么改、怎么验 |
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
- **提交**：`docs/HANDOFF.md` 与 `scripts/handoff-status.mjs` 应作为同一治理提交；本文不是信任根，不需要 `trustRootApprovals`，但改动 `§4` 的指针时要同步核对被指向的文件是否仍存在。
