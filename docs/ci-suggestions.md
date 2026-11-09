# CI / 约束建议单

> 规则见 `AGENTS.md` 第 5 节：同一类错误第 2 次出现时，AI 停止「再修一次」，改为在这里追加一条建议。
> AI 只追加，不删改历史；是否落地由人类决定。

---

## #1  把「仓库没有 git」变成硬故障（2026-11-06，AI 提）

- **复发问题**：`.github/workflows/ci.yml` 写得很完整，但仓库从未 `git init`，CI 一次都没在干净 runner 上跑过；所有「CI 绿」实际都是写码者在本机自跑。
- **根因层级**：流程（不是代码）。
- **建议做法（人工执行）**：
  1. `git init` + 首次 commit + 推远端；
  2. 保护分支要求 `verify` 必过；
  3. 打开 Actions 的 artifact 保留，`verify-evidence` 作为合并依据。
- **落地后的约束**：合并前必须存在最近一次成功 run 的 `artifacts/verify-*.json`，且 `environment.gitCommit` 与待合并提交一致。
- **验收**：连续 3 个不同提交在 Actions 上跑绿 → 满足 L1 门票之一。
- **风险**：无（不改变任何代码路径）。

---

## #2  cjx8 抓取源的退场计划（2026-11-06，AI 提）

- **复发问题**：cjx8 详情页有 WAF、robots 明令封禁 AI 爬虫，当前 3 个 html 源仍依赖它取量，属于随时会失效且带法律风险的上游。
- **根因层级**：数据源依赖。
- **建议做法**：按 `constraints.json` 的 `no-new-cjx8-source` 冻结新增；逐步替换为授权 API / RSS，cjx8 只保留「标题 + 链接」。
- **落地后的约束**：`no-new-cjx8-source` 从 `warn` 升级为 `block`，并把 `src/lib/defaults.ts` 从 `allowFiles` 移除、收口到独立 `sources/cjx8.ts` 便于一次性下线。
- **风险**：短期线索量下降，需要人工确认可接受的缺口。

---

## #3  契约/冒烟测试必须自带 env，不能依赖调用壳（2026-11-07，AI 提）

- **复发问题**：`npm run verify -- --full` 的 `contract` 步骤会**假红**。`tests/api-contract.test.ts:11` 取 `process.env.WORKER_TOKEN || "zhxb-dev-secret"`，而它 spawn 的 `next start` 会自动加载 `.env.local`；`.env.local` 里 `WORKER_TOKEN` 是 43 位随机串（不是默认值）时，带 token 的 `/api/scheduler` 用例必得 401。本次全量验证因此红过一轮（7/8），同一命令在 shell 里先导出 `WORKER_TOKEN` 后立刻 8/8。
- **根因层级**：测试环境依赖（不是代码缺陷）。同类问题还会出现在 `ADMIN_SECRET`、`SMTP_*`、`TRUST_PROXY` 上。
- **建议做法（人类改，属于外循环资产）**：让测试自己加载 `.env.local`（`node --env-file=.env.local`，Node 22 已支持），或在 `scripts/verify.mjs` 里给 `contract` / `smoke` 步骤注入最小 env 集合，而不是继承调用方 shell。
- **落地后的约束**：`verify.mjs` 的每个步骤显式声明所需 env；契约测试在「`.env.local` 存在随机 token」的环境下必须仍能绿。
- **验收**：清空 shell 的 `WORKER_TOKEN` 后直接 `npm run verify -- --full` 8/8。

---

## #4  并发会话 / 端口占位导致 full 假红与证据锚点缺失（2026-11-07，AI 提）

- **复发问题**：多个会话并行动手时，A 会话跑 `verify -- --full` / `next build`，B 会话的 `guard-stub.mjs` 占住 3000，`contract` 因「契约测试服务未就绪」15/15 假红；同时 `1d362b5` 把 hydration 修复并入 affiliate 提交，`artifacts/verify-20261107-022008.json` 是 quick 且 `gitCommit=null`，无法把证据锚到当前 HEAD。
- **根因层级**：流程 / 环境。
- **建议做法（人类改，属于外循环资产）**：
  1. `scripts/verify.mjs` 启动前检查 3000/3200 是否被占、是否已有 build/verify 进程；发现即 `exit 2` 并提示先跑 `scripts/dev-stop.ps1`；
  2. 证据包增加 `gitCommit` 必填校验，`quick` 模式显式标注「无 build/smoke/contract」；
  3. 约定同一时间只允许一个会话跑 full，其余会话只做只读审查。
- **落地后的约束**：`verify --full` 的 JSON 必须含 `environment.gitCommit == git rev-parse HEAD`；端口被占时不得继续跑 `contract`。
- **验收**：构造「3000 被 guard-stub 占 + HEAD 有未提交改动」场景，`verify --full` 直接失败并打印可操作提示，不再产生误导性的 15/15 contract 失败。
- **豁免风险**：低；只影响外循环入口，不改业务代码。

---

## #5  dev 刚停就 build 会假失败（2026-11-08，AI 提）

- **复发问题**：`scripts/dev-stop.ps1` 之后立刻 `npm run build`，进程 1.5s 内 `exit=1` 且 stdout/stderr 全空；等 5 秒后同一条命令 `exit=0`。`verify --full` 因此连续两轮红在 build（`artifacts/verify-20261108-135542.json`、`…143709.json`）。
- **复发次数 / 涉及文件**：2 次；`scripts/verify.mjs`、`scripts/dev-stop.ps1`。
- **根因层级**：环境（Windows 上 dev 进程退出后 `.next` 句柄未立刻释放，next build 拿不到目录锁后静默退出）。
- **建议做法（人类改，属外循环资产）**：
  1. `dev-stop.ps1` 在 kill 之后轮询「`.next` 目录可写」直到成功或 15s 超时再返回；
  2. 或 `verify.mjs` 的 build 步骤若 `exit=1` 且日志为空，自动重试 1 次并在证据里记 `retry: true`。
- **落地后的约束**：build `exit=1` + 空日志 = flake，必须自动重试一次，且两次结果都写进 `artifacts/verify-*.json`。
- **豁免风险**：低；只影响外循环入口，不碰业务代码。

---

## #6  图床白名单耦合导致丢图（2026-11-09，AI 提；同类第 2 次）

- **复发问题**：第 1 次是 `next/image` 白名单外图床让整页渲染中断（`docs/BUG经验记录.md` §5.1），修法是 `canOptimize()` + 原生 img 回退；第 2 次是采集侧继续用同一份白名单硬过滤，前端却已不用 optimizer，新图床的证据图**入库时即被永久丢弃**（`docs/项目分析报告-20261109.md` §3.1 P1）。本轮已用「宽松采集/展示 + 严格 optimizer」双通道修掉，并补了端到端用例。
- **复发次数 / 涉及文件**：2 次；`src/lib/image-hosts.ts`、`src/lib/post-images.ts`、`src/lib/ingest.ts`、`src/lib/queries.ts`。
- **根因层级**：数据 + 流程。同一份白名单同时承担「服务器端 optimizer 的 SSRF 边界」和「内容是否值得入库」两个完全不同的语义。
- **建议做法（人类改，属于外循环资产）**：
  1. 把 `IMAGE_HOSTS` 改名为 `OPTIMIZER_HOSTS`，在 `scripts/check-constraints.mjs` 增加规则：采集/展示路径（`post-images.ts` 的入库与过滤函数、`ingest.ts`、`queries.ts`）不得调用 `canOptimize()`；
  2. CI 增加一条端到端用例：不在白名单的 https 图片能从详情 HTML → `RawItem.images` → `post_images` → `getPost().images`。
- **验收**：往夹具里换一个全新图床域名，端到端用例仍绿；若有人把 `canOptimize` 接回采集链路，约束扫描必须红。
- **豁免风险**：中；将来若真的重新启用 `next/image` 展示，需要人工调整规则，避免误伤。

---

## #7  认证链路「静默失败 / 假成功」（2026-11-09，AI 提；同类第 2 次）

- **复发问题**：第 1 次是配了 SMTP 只打日志不发信却跳 `?sent=1`；第 2 次是评论表单四个失败分支直接 `return`、`sendCodeAction` 把 `redirect()` 放在 `try` 内被自己的 `catch` 吞掉（邮件已发出却提示失败）、以及限流桶可被攻击者借来锁死受害者邮箱。本轮已改为 `useActionState` 回执、redirect 出 try、限流「先预检再统一扣」。
- **复发次数 / 涉及文件**：2 次；`src/app/(site)/p/[id]/actions.ts`、`src/app/(site)/login/actions.ts`、`src/lib/login-limits.ts`。
- **根因层级**：流程 + 类型（Server Action 的返回值没有统一 schema，失败与成功无法区分）。
- **建议做法（人类改，属于外循环资产）**：
  1. CI 静态检查：`"use server"` 文件里的 `redirect(` 不得出现在 `try` 块内部；表单类 action 不得裸 `return`；
  2. E2E 覆盖评论失败（空内容 / 纯链接 / 重复）与成功、发码失败提示，断言 `role="alert"` 出现且输入不被清空。
- **验收**：把任一失败分支改回裸 `return`，CI 必须红；浏览器里失败时输入框内容仍在。
- **豁免风险**：低；只对表单类 action 生效。

---

## #8  证据与 CI 锚点仍未闭环（2026-11-09，AI 提；交人）

- **事实**：`.github/workflows/{ci,codeql,e2e}.yml` 的 `branches: [main]` 与实际分支 `master` 不一致，push 不会触发工作流；`constraints.json` 的 L0 rationale「仓库尚未 git init」已过期（已有多次提交）；#3/#4/#5 建议尚未落地；提交前生成的 `artifacts/verify-*.json` 的 `gitCommit` 指向父提交。
- **建议做法（人类改，属于外循环资产）**：工作流分支统一为 `master`；由人更新 `constraints.json` 的 rationale 与信任阶梯评定（AI 无权改 rules）；把「提交后重跑 `verify --full` 且 `environment.gitCommit == HEAD`」写成提交前检查。
- **验收**：push 后 GitHub Actions 有干净 runner 运行记录；证据 JSON 的 `gitCommit` 与 HEAD 一致。
- **豁免风险**：低。

---

## #9  本轮扫描发现、未在代码层修的架构级项（2026-11-09，AI 提；交人评估）

| 项 | 证据 | 为什么本轮不修 |
|---|---|---|
| SSRF 校验与实际连接之间 DNS TOCTOU | `src/lib/ssrf.ts` 的 `lookup` 与 `fetchers.ts` 的 undici `fetch` 各自解析 | 需自定义 undici Dispatcher 把已校验 IP pin 到连接，属架构改造 |
| 反代模板信任 `CF-Connecting-IP` 且未剥离 | `src/lib/req.ts`、`deploy/nginx.conf` | 涉及部署配置与信任边界，需人确认反代拓扑 |
| 多进程启动并发补列 / 索引未纳入版本化迁移 | `src/lib/defaults.ts`、`src/lib/migrations.ts`、`src/lib/schema.ts` | 需停机维护窗口、备份与回滚脚本（对应报告 P0 #5 外键迁移） |
| 限流与会话状态为单实例内存态 | `src/lib/ratelimit.ts`、`src/lib/lock.ts` | 多副本前必须上 Redis/PG，属架构级 |
| `scripts/prune.mjs` 用本地时区拼 cutoff，与运行时口径不一致 | `scripts/prune.mjs` | 脚本为独立 .mjs，不注册 TS 解析钩子，需单独改造 |
| 验证码明文入库、会话不可吊销 | `src/lib/queries.ts`、`src/lib/auth.ts` | 需数据迁移与密钥方案，属报告第三梯队 |
