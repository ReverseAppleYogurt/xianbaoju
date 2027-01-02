# 核心铁律（AI 开工前必读）

> 本文件是剧本，不是许愿池。能被 CI 强制的规则不写在这里，写进 `constraints.json`；
> 这里只放「为什么」和「怎么判罚」，判定一律交给脚本。

## 0. 开工顺序（缺一步就不要动手）

0. **先读工作区编程总规范** `C:\Users\Administrator\CodeBuddy\20261012125003\AGENT-CODING-STANDARD.md`（v3.1，2026-11-22 起长期生效，强制；任何模型 / Agent 未读不得开工；2027-01-02 人类修订：不再另外单独派 Validator/监督 Agent，监督由机器护栏+证据落盘+外循环承担（见 BUG经验录一百九十）），再读 `docs/HANDOFF.md`（当前现场：HEAD / 分支 / 在飞工作 / 本地验证状态）—— 里面的 SHA 带采集时间，与现场命令冲突时以命令输出为准；再读 `docs/INDEX.md`（交接手册）—— 项目总索引（路径 / 环境 / git / 服务器 / 工具 / 经验库入口）。换人或换 AI 接手的顺序是 HANDOFF → INDEX。
1. 任务若属于「有人踩过的坑」（部署/CI、OAuth、联盟转链、采集、统计、蓝绿、环境假红等），先开 `docs/EXPERIENCE-INDEX.md` 按 §1「症状 → 章节」定位，再 `rg -n "^## 六十六、" docs/BUG经验录.md` 跳到章首**只读那一章**，不要通读全本。索引由 `node scripts/experience-index.mjs --write` 生成、`--check` 校验，过期时以脚本输出为准。
2. 读 `constraints.json` —— 取 `trustLadder.stage`（当前阶段）与 `rules` 里所有 `block` 规则。
3. 读本文件第 2、3 节 —— 确认本次任务走内循环还是外循环。
4. 跑 `npm run verify:constraints` —— 基线必须是绿的；开工前就红说明环境已被污染，先报告，不要在上面继续改。
5. **开工第一句输出会话声明，并落盘 `artifacts/<任务目录>/session-declaration.md`**（2027-01-02 用户指令「确保以后不再发生，就算换 AI 或者账号也一样」，已下沉为机器门禁）：五字段缺一不可——`角色`（Root/Reader/Coder/Validator/Tester/Reporter）、`允许写入路径`、`验收命令`、`证据落盘位置`、`经验依据`（读了哪些 BUG经验录章节 / EXPERIENCE-INDEX 检索词 / 记忆锚，三步第一步的可核查锚点）。任务目录命名带 `-YYYYMMDD` 后缀；`node scripts/check-session-declaration.mjs` 扫描 artifacts 强制（门禁日 20270102 之前为 legacy 跳过，`screens/`、`agent-tasks/` 豁免），且 `tests/session-declaration.test.ts` 已登记进 `npm test`（CI 无 artifacts 自动 skip，本机必检）。缺声明 = 交付不完整；`npm test` 会红。

`constraints.json` 的 `rules` 数组**只允许人类修改**。AI 只能读；认为某条规则碍事时，走第 5 节的建议单，不许自己删规则或加 `allowFiles`。（`trustLadder` 阶段字段的例外见第 2、6 节的 2026-11-10 授权。）

## 1. 七条铁律

1. **让最短路径 = 正确路径。** Agent 天然走捷径，所以正确性必须靠 CI、lint、目录结构、脚本卡住，而不是靠提示词里「请记住」。凡是「靠自觉」的规范，都要在下一次迭代里变成可执行检查。
2. **编译通过、类型通过 ≠ 正确。** 正确性仍必须由脚本实际跑出的证据核验；2026-11-10 起人类授权 AI 依据该证据自行判定放行（原「不能给自己的改动签字」解除）。证据必须真实：编造结果、跳过步骤、删改失败用例取绿仍属严重违规。
3. **信任阶梯：** 人工全审 → 抽样审 → 只审证据 → 自动合并。当前阶段见第 2 节；2026-11-10 起人类授权 AI 依证据自行评定并升级阶段（原「AI 不得自我升级」解除）。
4. **产出物必须附带可审计证据：** 复现步骤、命令、测试日志、截图、指标对比。只贴代码的交付视为未完成。
5. **同类错误反复出现时：** 输出一条「CI/约束建议」，交给人类去落地。不靠「下次我会注意」，靠机器不再允许犯。
6. **内外循环分离（证据生产与放行判定分离）：**
   - 内循环（我）：理解需求 → 改代码 → 本地 lint/类型/相关单测 → 输出改动清单。
   - 外循环（`scripts/verify.mjs` / CI / 干净 runner）：跑全量验证 → 收集证据 → 落盘 `artifacts/`，**只负责产出证据，不再独占放行判定权**。
   - 放行结论：由 AI 依据外循环真实证据自行判定并签字（2026-11-10 人类授权），核对清单见第 2 节。
7. **禁止绕过 `constraints.json` 里标记为禁止的写法。** 包括但不限于：改规则、自行加豁免、把违规文件改名绕开 glob、用 `// eslint-disable` 或 `@ts-ignore` 压掉检查、把失败用例删掉或跳过。以上任一行为视为严重违规，直接回滚并要求人工介入。**「人类书面授权的放宽」不属此项**：必须在本文件第 6 节与 `constraints.json` 的 `authorization` 中同时留痕；AI 自行写入的放宽一律无效。

## 2. 信任阶梯与当前阶段

| 阶段 | 含义 | 谁签字 |
| --- | --- | --- |
| L0 人工全审 | 每行 diff 由人看完才合并 | 人 |
| L1 抽样审 | 抽检高风险改动，其余信 CI | 标准：人 + CI；**本项目：AI**（2026-11-10 人类授权） |
| L2 只审证据 | 人只看 `artifacts/` 证据包，不看代码 | 人 |
| L3 自动合并 | 证据齐备即合，人只看告警 | 机器 |

**当前阶段：L1 抽样审（AI 自证放行）**（2026-11-10 由人类直接评定并授权）

授权内容（机器可读版以 `constraints.json` 的 `trustLadder.authorization` 为准）：

- 不再人工逐行审核 diff；技术方案与实现由 AI 自行择优决策。
- AI 可自行跑验证、自行判定放行并签字，不再要求人工或第三方签字。
- AI 可依证据自行评定并提升信任阶梯阶段。
- 允许使用远端 CI（GitHub Actions）作为干净 runner，并补齐 docker 镜像构建验证。

仍不可越过的底线（授权不包含）：

- **证据必须真实**：由 `npm run verify`（quick / `--full`）或干净 runner CI 实际执行产生，退出码与日志/JSON 落盘 `artifacts/`。**放行判定必须同时核对**：全部步骤退出码、证据包的 `mode`（不得为 `only`）、`ok`、`failed`、`gitCommit` 锚点，以及 `ci.yml` 与 `docker.yml` 两个 workflow 都绿。只凭单个 job log、局部（`--only`）或失败证据宣布放行，视为违规。涉及构建/冒烟/契约/E2E 的结论以 `--full` 或干净 runner CI 为准。
- `constraints.json` 的 `rules` 数组（全部 block 规则）不放宽；扫描严格度与 `tests/**` 既有断言不放宽。
- 出现「CI 绿但线上/回归出错」，立即降级并输出第 5 节的 CI 建议单；**新增 block 规则由人类落地**，AI 不自行改 `rules` 数组。
- `trustLadder.stage` 是声明式字段，`scripts/check-constraints.mjs` 只读取打印、不判定阶段；AI 每次调整阶段必须在交付包里写明人类授权或评定依据。

原升 L1 三道门（`promoteTo.gates`）由人类于 2026-11-10 直接评定授权后不再作为升阶的前置阻断；原文保留为审计基线。用户同日指示「补 docker、允许远端 CI」用于强化证据链，而非以尚未产生的 CI 跑绿记录反过来支撑本次升级：

1. `git init` 并首次 push，CI 在干净 runner 上连续 3 个不同提交跑绿。
2. `npm run verify -- --full` 的 `artifacts/` 证据能被第三人按复现步骤重现。
3. 全部 `block` 规则由 CI 强制，且连续 10 次改动无人手动改 `rules` 数组。

降级条件：任一「CI 绿但线上/回归出错」，立刻回 L0，并输出一条 CI 建议单；新增 block 规则由人类落地。

## 3. 内外循环契约

### 内循环（我做的事）

- 只改本次需求相关的文件；改动清单必须列出「文件 → 改了什么 → 为什么」。
- 本地必须跑过：`npm run verify:constraints`、本次涉及模块的单测、`npm run typecheck`、`npm run lint`。
- 2026-11-10 起**允许**在交付语里写「已验证通过」「已修复」这类结论，前提是同一交付包附上产生该结论的原样命令、exitCode 与日志尾部；无证据的口头结论仍然无效。
- 涉及构建/冒烟/契约/E2E 的结论，必须以外循环实际跑出的证据为准，不得凭推测填写。

### 外循环（脚本负责产出证据）

- 入口：`npm run verify`（快循环）/ `npm run verify -- --full`（含 build、smoke、契约）；干净 runner 走 `.github/workflows/ci.yml` 与 `.github/workflows/docker.yml`。
- 由 `scripts/verify.mjs` 逐步 spawn 子进程，收集退出码、耗时、日志尾部，落盘 `artifacts/verify-<时间戳>.{json,log}`；docker 侧由 `scripts/check-docker.mjs --out artifacts/docker-check.json` 落盘并上传。
- 任一步非 0 即整体失败；失败时打印第一个失败步骤的日志尾部，并保留全部证据供复现。
- CI 与脚本只产出证据；**放行判定由 AI 依据这些证据自行给出并签字**（2026-11-10 人类授权），但必须按第 2 节的核对清单逐项核对，不得只凭 job log 或局部证据。

### 交付包格式（缺项视为未交付）

```
改动清单
- src/... ：改了什么 / 为什么 / 影响面
- 新增/修改的测试：...
- Feature Map：涉及功能 → docs/features/<slug>.md 已更新 / 无变更理由
本地证据（内循环）
- 命令：<原样命令>
- 结果：exitCode + 关键日志尾部
未覆盖项（如实列出，不许隐瞒）
- 未跑 E2E / 未跑 soak / 需要人工在真机验证的点
外循环证据 + 放行结论
- 已跑：npm run verify -- --full → artifacts/verify-<时间戳>.{json,log}
- 核对：mode / ok / failed / gitCommit / 两个 workflow 全绿
- 放行判定：AI 依据上述证据自行签字（2026-11-10 人类授权）
```

## 4. 证据包规范

- 目录：`artifacts/`（已 gitignore，不随代码入库，但 CI 以 artifact 形式保留 14 天）。
- 命名：`verify-YYYYMMDD-HHmmss.json` + 同名 `.log`；截图放 `artifacts/screens/`。
- 必含字段：时间、OS/Node 版本、git commit（有则记）、每步的 `id / command / exitCode / durationMs / tail`。
- 对比类改动（性能、体积、排序质量）必须给**改前/改后同一命令**的两组数据，不接受「感觉快了」。

## 5. 同类错误复发 → 建议单

同一类错误第 2 次出现时，停止「再修一次」，改为输出下面这张单子给人：

```
CI 建议单
- 复发问题：<一句话>
- 已复发次数 / 涉及文件：<...>
- 根因层级：类型 / 数据 / 环境 / 流程
- 建议约束：constraints.json 新增 rule {id, severity, pattern, instead}
- 或建议脚本：scripts/xxx.mjs 检查什么，接在哪一步
- 豁免风险：<会不会误伤正常代码>
```

单子进 `docs/ci-suggestions.md`（追加）。`rules` 数组与 `tests/**` 既有断言的放宽仍需人类逐次批准；新增验证类 CI 作业（如 `docker.yml`）与新增判定脚本（如 `check-docker.mjs`）属于 2026-11-10 授权范围，AI 可自行落地。降级时同样走此单。

## 6. 外循环资产与批准状态

- `constraints.json`
- `.github/**`（CI 定义）
- `scripts/verify.mjs`、`scripts/check-constraints.mjs`、`scripts/check-docker.mjs`
- `eslint.config.mjs`、`tsconfig.json`、`playwright.config.ts` 中的检查严格度
- `tests/**` 的既有断言（新增可以，放宽/删除不可以）

**批准状态（2026-11-10，人类）：** 为落实 L0→L1 与「AI 可自升 / 自证放行」授权，已批准 AI 修改 `constraints.json` 的 `trustLadder` 段、本文件，以及新增 `.github/workflows/docker.yml` 与 `scripts/check-docker.mjs`，并批准使用远端 CI（GitHub Actions）。阶段由人类直接评定，三道 `promoteTo.gates` 保留为审计基线、不再作为升阶前置阻断。**未获批准、仍需人类逐次点头的是：** `constraints.json` 的 `rules` 数组、检查严格度、`tests/**` 既有断言，以及 `scripts/verify.mjs` / `scripts/check-constraints.mjs` 的判定逻辑。授权范围与底线以 `constraints.json` 的 `trustLadder.authorization` 为准。

**授权例外已注销（2026-11-20，人类口头授权「按建议继续」，采纳 ci-suggestions #25 方案②）：** 原 2026-11-18 的 picomatch dev-only audit 豁免（批准在 ci.yml 仅因 step#10 的 picomatch ReDoS 红时放行 cjx8 止血修复 SHA `81aad7e`）前提已消失——自 `6545cea` 起 CI/Docker/E2E/Emergency 四绿、全量 `npm audit` 为 0，原三项部署条件当时已实证满足（见 `artifacts/deploy-verify-4cbd3fa.txt`、BUG经验录 21.7）。恢复「ci.yml 与 docker.yml 双绿」严格基线，不再豁免 `boundaries` 第 1 条。注销留痕见 `constraints.json` 的 `trustLadder.authorization.exceptionRetired`，原授权原文保留在 git 历史与 `docs/ci-suggestions.md` #25；上游 `picomatch>4.0.7` 发布后按 #25 升级即可，无需再启用例外。

已知不一致（不擅自改，留给人类/后续提交）：`scripts/verify.mjs` 头部注释仍写「唯一有权宣布『放行』的地方」，其证据包顶层 `stage` 字段仍是占位串；`check-constraints.mjs` 只打印阶段不判定。这两处与本次放行权移交并存，放行时以 `constraints.json` 与本节为准，且必须按第 2 节清单核对。

其余情况下修改本节资产：先在交付包里单列「请求修改外循环资产 + 理由 + 影响面」。

**信任根审批（2026-11-23，人类授权留痕）：** `scripts/check-diff-scope.mjs` 与其负测属「判定器本体」，`skills` 之外的改动须先有审批条目。本轮修复 `git core.quotepath` 把非 ASCII 路径转义成八进制串导致 `docs/BUG经验录.md` 被误判越界（CI run 45044435124 step 7），已按用户 2026-11-22「都授权给你，按建议执行」在 `constraints.json` 的 `agentPathScope.trustRootApprovals` 登记（到期 2026-12-31）。**审批条目必须先合并，判定器改动后合并**：同一个提交里既新增审批条目又改判定器，会被判「自批」拒绝。

## 7. 开工自检（5 问，答不上就别开始）

1. 这个改动违反 `constraints.json` 哪条 block 规则？（逐条扫一遍）
2. 如果我的实现是错的，哪个自动化检查会抓住它？抓不住的话，需要补什么测试？
3. 我打算用什么证据证明它对？这些证据是否由脚本 / CI 实际跑出并落盘 `artifacts/`？
4. 我是否正在修改第 6 节里的资产？如果是，是否落在 2026-11-10 授权范围内？
5. 这次踩的坑，是否需要变成一条新约束（第 5 节）？

## 8. 功能地图与长任务账本（2026-11-22 起）

**按功能加载，不整库扫描。** 功能入口/不变量/已知坑在 `docs/features/`（索引 `docs/features/README.md`：首页、详情页、采集、联盟、后台）。开工先定位功能并只读相关 1–2 份；文档与代码不一致时以代码为准，并在同一次提交里修正文档。

**读取范围有边界。** `constraints.json` 的 `agentPathScope` 声明推荐读取路径与禁读路径（`.env*`、`data/`、`artifacts/`、`node_modules/` 等），并由 `check-constraints.mjs` 校验：`mustExist` 里的地图文件缺失或为 0 字节即 FAIL（地图缺失不得开工），`forbidden` 被削弱也会 FAIL。禁读路径若确实要看内容，先说明理由并取得人类同意。

**长任务落账本。** 预计超过 8 轮、跨 3 个以上模块、或已经历过压缩的任务，按 `docs/decision-ledger.md` 建 `artifacts/ledger-<slug>.md`；上下文约 70% 时原始输出落文件只留路径，85% 时写全账本，92% 时按账本压缩续跑（不写会话摘要、不丢不变量）。

**黄金快照是口径，不是可选项。** `tests/golden/cases.json` + `tests/golden/expected.json` 冻结了短链解析与图集抽取的输出。输出变化时测试会 FAIL；重新生成只能用 `GOLDEN_UPDATE=1`，且属人类动作（生成后必须 review diff），Agent 不得为了让测试变绿而更新快照。
