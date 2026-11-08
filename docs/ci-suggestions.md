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
