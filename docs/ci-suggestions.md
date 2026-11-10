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

---

## #10  CI 建议单：图床白名单第三次被复用到浏览器加载边界（2026-11-09，AI 提；交人落地）

- **复发问题**：同一份 `src/lib/image-hosts.ts` 的 `IMAGE_HOSTS` 被同时当作「next/image optimizer 的服务端 SSRF 边界」「采集/展示的宽松入库边界」与「CSP `img-src` 的浏览器加载边界」。本轮曾把 CSP `img-src` 收到该白名单，会确定性拦掉所有未登记图床（`post-gallery.tsx` 用原生 `<img>` 直连），已撤回。
- **已复发次数 / 涉及文件**：3 次（#6 已记 2 次）；`src/lib/image-hosts.ts`、`src/lib/post-images.ts`、`src/components/post-gallery.tsx`、`src/lib/csp.ts`、`next.config.ts`、`tests/post-images.test.ts:59-83`。
- **根因层级**：数据 / 流程（单一白名单承载三种互斥语义，且没有构建期校验防止再次耦合）。
- **建议脚本**：`scripts/check-csp-images.mjs` 扫描 `data/zhxb.db` 的 `post_images.url` / `posts.image` / 正文 `<img>` 实际域名，与 `buildCsp()` 的 `img-src` 比对，接在 `scripts/verify.mjs` 的 constraints 之后；新图床出现时要么自动登记、要么走同源图片代理，不再靠白名单硬卡浏览器。
- **或建议约束**：由人给 `constraints.json` 增 `{ id: "no-csp-optimizer-host-coupling", severity: "block", pattern: "img-src[^\\n]*(?:IMAGE_HOSTS|https://\\*\\.)", instead: "展示层用 img-src https: + report-to 观测；optimizer 白名单只服务 next.config.ts" }`（`rules` 数组仅人类可改）。
- **豁免风险**：低；脚本只比对域名并报警，不拦截采集内容。

以下为未覆盖项清单（非建议单，交人评估，不作为本轮交付结论）：

| 项 | 证据 | 未覆盖原因 |
|---|---|---|
| 管理员会话对「同源 XSS 提权」无二次校验 | `src/lib/guard.ts:9`、`src/app/admin/actions.ts` 共 23 个 action | `HttpOnly` 只挡读 cookie；要防需给全部后台动作加 CSRF token / 二次口令，属产品与交互决策 |
| `trusted-types` 强制 | `src/lib/csp.ts` | Next 16 的 bootstrap / RSC flight 内联脚本兼容性未验证，贸然启用会整站白屏 |
| `stripTags` 反转义语义易被误用 | `src/lib/html.ts:44-46` | 改行为会改变存量正文显示效果，需一次数据回归 |
| `sources.url` 可扩张 `/go` 动态跳转白名单的域名策略 | `src/app/admin/actions.ts:234-268`、`src/lib/queries.ts:617-628` | 需人先定允许哪些公网采集源域名；本轮只补了协议校验 |
| 反代之后的 CSP 响应头无断言 | `deploy/nginx.conf`、`tests/api-contract.test.ts` 直连 3301 | 需部署环境或反代容器化测试，涉及外循环资产 |
| E2E 曾未纳入 `verify --full` | `scripts/verify.mjs` | 当前 `STEPS` 含 `e2e-security` 步骤；该资产改动需人批准，见下方「请求修改外循环资产」 |

---

## #11  本轮 bug 扫描结果与剩余边界（记录，非建议单；2026-11-09）

以下为现场复核记录，不作为交付结论。改动记录（命令输出见 `artifacts/`）：契约缺 `WORKER_TOKEN`、伪造 `CF-Connecting-IP`、契约依赖宿主 DB、后台写入 URL 与 `/go` 口径、颜色白名单误拒、URL 未归一化、限流桶混合窗口、`csp-report` 单桶，以及图片代理的限流单桶与漏配密钥破图。未处置项如下，均为框架或物理条件限制，交人评估：

| 项 | 证据 | 边界 |
|---|---|---|
| `/p/999999`（格式合法但不存在）实测仍返回 200 软 404 | `src/proxy.ts:13,38`、`src/app/(site)/p/[id]/page.tsx:91-94`、`curl -s -o NUL -w "%{http_code}" http://127.0.0.1:3000/p/999999` → 200 | proxy 运行在 Edge 边界，不能直接 import `better-sqlite3` 查库；切换到 Node runtime 或改路由结构需框架级验证 |
| `style-src` 完全去掉 `'unsafe-inline'` | 全站 200+ 处 React `style={{...}}` 动态属性 | 需把所有动态样式改成 CSS 变量 + class，属大范围重构；旧浏览器可用 `CSP_STYLE_COMPAT=1` 临时兼容（旧文档写的 `NEXT_PUBLIC_CSP_TRUSTED_TYPES` 键名不存在，已修正） |
| Trusted Types 强制 | `src/lib/csp.ts` 的 `buildCsp(opts.trustedTypes)` | 当前**默认强制**，且已由本机安全 E2E 4/4 验证详情页正常渲染；回退开关是 `CSP_TRUSTED_TYPES=off`；上线前仍建议先 `CSP_REPORT_ONLY=1` 灰度观测 |
| 图片代理多实例密钥一致、DNS TOCTOU | `src/lib/img-proxy.ts`、`src/lib/ssrf.ts` | 单实例用进程内临时密钥；多实例必须显式配 `IMG_PROXY_SECRET`；DNS 复查与实际连接之间需 pin IP，属架构改造 |
| GitHub 托管 runner 上的干净外循环证据 | `.github/workflows/ci.yml`（现场复核：三个工作流 branches 字段为 `master`） | 本机无干净 runner 与 secrets，不能代跑；需人 push 后以 Actions 记录为准 |
| 工作树未提交 / 并发会话在制品 / L0 逐行签字 | `git status --porcelain`、`constraints.json:8` | 外部进程状态与人工评审，代码层无法消除；当前只产出证据包，不代签 |

---

## #12  请求修改外循环资产（交人批准）

按 `AGENTS.md` 第 6 节，以下资产改动需人在逐行审时批准；AI 未改 `constraints.json` 的 `rules`、未放宽任何判定：

| 资产 | 理由 | 影响面 |
|---|---|---|
| `scripts/verify.mjs` 新增 `e2e-security` 步骤 | 让浏览器层 XSS 回归进入唯一外循环入口 | full 步骤 8→9；`artifacts/verify-*.json` 的 `steps`/`summary` 结构变化；依赖 build；超时预算 420s；runner 需 Chromium |
| `scripts/verify.mjs` 的 `contract` step 注入固定 `WORKER_TOKEN` / `ADMIN_SECRET` | 干净 runner 上 `/api/scheduler` 不再恒 401，存量 token 相关 skip 从跳过变执行 | 契约用例数变化；`/api/img` 的拒绝路径统一为 403 |
| `.github/workflows/ci.yml` 增 `playwright install --with-deps chromium` | 配合上述 e2e 步骤 | CI 需下载浏览器，时长增加；步骤名已同步为 9 项 |
| `.github/workflows/{ci,codeql,e2e}.yml` 的 `branches: [master]` | 现场复核时已是 `master`（并发会话改动），修 #8 记录的 push 不触发 | 首次 push 会触发三条工作流；`e2e.yml` 全量 Playwright 与 verify 内安全 E2E 会重复执行，需人决定是否去重 |

**批准记录（2026-11-09）**：用户回复「都批准」，上述 4 组外循环资产改动（`scripts/verify.mjs` 的 9 步与 contract env、`ci.yml` 的 Chromium 安装、三条工作流 `branches: [master]`）已获人类批准。`constraints.json` 的 `rules` 与 `trustLadder` 仍由人类维护，本次未改；`e2e.yml` 与 verify 内安全 E2E 的重复执行暂保留（前者全量、后者安全子集），如需去重请人类指示。

**签字确认（2026-11-09）**：用户书面确认「都确认签字批准」，对本轮 XSS 加固与收尾改动按 L0 人工全审流程签字。`constraints.json` 的 `trustLadder` 仍为 L0；升级 L1 仍需满足 `promoteTo.gates`（CI 在干净 runner 连续 3 个不同提交跑绿等），本次签字不构成阶梯升级。

**基础防御加固签字（2026-11-09）**：用户书面确认「L0确认签字」，对基础防御加固（启动自检、凭据治理、会话代际、审计、请求面、响应头、nginx、容器运行时、备份恢复、依赖审计）按 L0 人工全审签字。`trustLadder` 仍为 L0，未升级。

**边界加固放行签字（2026-11-10）**：用户按推荐选项批准放行本轮边界加固（会话短 TTL/iat、推送 VAPID/规则/转义、推送通道 SSRF、规则短缓存、CI 最小权限）。签字范围为当前 HEAD 之后的本轮补丁。

- 放行依据：`artifacts/verify-*.json` 的 9/9 `ok=true` + 干净的 `git status`；最终证据以提交后重跑的 artifact 为准。
- `constraints.json` 的 `trustLadder` 仍为 **L0**：升级 L1 需 `promoteTo.gates`（干净 runner 连续 3 个不同提交绿等），本轮不满足，不做阶梯升级。
- 不因放行而消失的未覆盖项：同源 XSS 提权不可根治（仅缓解）、外链钓鱼语义风险、依赖供应链完整审计、干净 GitHub runner 结果、视觉/soak 回归。

---

## #13  CSP 默认值变更留下互斥断言，`npm test` 恒 1 红（2026-11-10，AI 提；交人批准）

- **事实**：`a2c9afe`「默认强制 Trusted Types」把 `src/lib/csp.ts:28` 改成 `opts.trustedTypes ?? true`，同时更新了 `tests/security.test.ts:61,80-82`（断言 `buildCsp("abc123")` **含** TT），但漏了 `tests/security-hardening.test.ts:11,16`（断言 `buildCsp("abc")` **不含** TT）。两条既有断言对同一个无参调用给出相反期望，**改实现无法同时满足**：默认值 true 则后者红，默认值 false 则前者红。
- **影响**：`npm test` 恒为 178/179，`npm run verify -- --full` 恒 FAIL；本次 `artifacts/verify-20261110-114033.json` 是 9 步中 8 步绿、仅 `test` 红。`build 745.7s / smoke 6.7s / contract 6.1s / e2e-security 12.8s` 均通过，与本次「用户级推送规则」改动无关（该提交与两个测试文件均未被本轮修改，`git show HEAD:` 已复核）。
- **根因层级**：流程（安全策略默认值变更没有「所有引用点」清单）+ 测试资产（同一契约被两处断言重复表达）。
- **建议做法（人类改，属于外循环资产，AI 未改）**：二选一，且**任一方案都必须修改一条 `tests/**` 既有断言**，按 `AGENTS.md` 第 6 节需人批准：
  1. **保留默认强制**（推荐，与 `a2c9afe` 及 `src/proxy.ts:47-52` 意图一致）：把 `tests/security-hardening.test.ts` 的标题改为「Trusted Types 默认强制、可显式关闭」，第 16 行改为断言默认含 `require-trusted-types-for`，并把第 17 行的显式 true 改成显式 `{ trustedTypes: false }` 断言不含；
  2. **回退默认强制**：`src/lib/csp.ts:28` 改回 `?? false`（`proxy.ts` 已显式传 `CSP_TRUSTED_TYPES !== "off"`，生产行为不变），同时把 `tests/security.test.ts:61,80-82` 改成显式 `buildCsp("abc123", { trustedTypes: true })`。
- **落地后的约束**：把 TT 默认值抽成单一导出常量，两个测试都引用该常量，禁止再各自写「默认含/不含」的字面量；CI 增一条检查：改动 `src/lib/csp.ts` 时，所有 `buildCsp(` 调用点的断言必须同步出现在同一提交。
- **验收**：`npm test` → 179/179；`npm run verify -- --full` → 9/9 PASS 且 `artifacts/verify-*.json` 的 `ok=true`。
- **豁免风险**：低；只统一测试口径，不改线上 CSP 响应头（方案 1 完全不动实现）。
- **批准与落地（2026-11-10）**：用户选择**方案 1** 并明确批准修改 `tests/**` 既有断言。已把 `tests/security-hardening.test.ts` 的标题与两条断言统一到「默认强制 TT、显式关闭才不下发」；`src/lib/csp.ts` 与 `src/proxy.ts` 一字未改，线上 CSP 响应头不变。
- **验收结果（2026-11-10）**：`npm test` → 179/179；`npm run verify -- --full` → `artifacts/verify-20261110-211455.json` 的 `ok=true`、`summary=9/9 passed`、`gitCommit=a2c9afe`（build 798.7s）。全程走 `guard-verify.ps1`：先一次性停真实 dev，用 200 stub 占 3000 避免自愈守护清 `.next/lock`，finally 恢复 dev（`/api/health` 实测 200）。guard 证据在 `C:\Users\Administrator\CodeBuddy\20261012125003\artifacts\guard-20261110-211450\`。

---

## #14  多 agent 防黑客评审遗留项（2026-11-10，AI 提；交人决定，AI 未落地）

- **背景**：5 个只读子代理分别评审认证/接口（A）、数据/注入/SSRF（B）、基础设施/响应头（C）、测试证据覆盖（D）与竞品防护情报（E）；竞品仅用本地存档，未发起网络抓取（cjx8 robots.txt 封 AI 爬虫）。完整评审输出与本次改动清单/证据见交付包。
- **本轮已落地（内循环可改文件）**：`isAllowedUrl` 结构闸门 + `/go` 归一化跳转、IPv6 展开写法与逐跳端口校验、`x-real-ip` 信任收窄、`safeNext` 统一（针对 cjx8 WAF `redirect` 未白名单）、`/api/import` 输入夹取、采集响应体 2MB 上限、413 分支补 CSP 头、`/api` chunked 拒绝、`.dockerignore` 排除真实密钥、runner 只带 `backup.mjs`、nginx 全 location 限流、备份文件 0600、样例去弱口令 + `SECURITY_STRICT=1`、运维日志 0600。
- **不重复提单**：DNS rebinding 的 IP pinning（#9:108）、验证码明文/会话吊销（#9:113）、同源 XSS→后台提权（#10:130）、`sources.url` 扩张 `/go` 动态白名单（#10:133）、反代后 CSP 端到端断言（#10:134）均已在册，本轮只是把能独立验证的外围闸门补齐。
- **请求人评估的运行时/架构项（改实现会动到既有断言或需要真机 Docker 验证，AI 未改）**：
  1. **安全开关单点绑 `NODE_ENV`**：`src/lib/auth.ts:55,79` 非生产回退公开口令、`worker-auth.ts:19` 回退 `dev-local-only`、`csp.ts:10` 非生产无 CSP；而 `tests/security-config.test.ts:42-49` 把 dev「零告警/secretsReady=true」固化为正确行为。要改实现必须同时改既有断言 → 需人批准。
  2. **SSRF 根治**：`assertPublicUrlDeep` 与 `fetch` 之间存在 DNS rebinding TOCTOU，需 undici `Agent({connect.lookup})` 固定 IP；涉及 `fetchers.ts`/`shortlink.ts`/`linkcheck.ts`/`api/img`，且需在生产验证采集兼容性。
  3. **接口鉴权/越权**：`/api/security-status` 与 `x-csp-disabled` 匿名泄露安全配置；`/api/push/subscribe` 匿名可 `INSERT OR REPLACE` 覆盖他人订阅；`worker-auth.ts` 允许 `WORKER_TOKEN` 回退 `ADMIN_SECRET`；`/api/health` 自建一套鉴权。前两项会改变 `tests/api-contract.test.ts` 已有 200/415 断言，需人批准后再动。
  4. **部署真机验证项**：backup sidecar 降权到 `user: "999:999"`（依赖宿主 `./backups` 属主，本机无 Docker 未验证，故未改）、`data/backups` 宿主 chmod 700、certbot 失败时 `exit 1` + 80→443 强制跳转与 server 级 HSTS、nginx 直出 4xx/5xx 补安全头（SSE location 已有 `add_header`，需注意继承覆盖）。
- **外循环资产请求（AGENTS.md 第 6 节，需人批准）**：`.github/workflows/ci.yml` 的 actions pin 到 commit SHA + `permissions: contents: read`；CI 增镜像层/构建上下文密钥扫描与 `npm audit --audit-level=moderate`；`artifacts/` 上传前脱敏；`scripts/verify.mjs:72,82` 固定测试凭据改运行时随机；`constraints.json` 新增规则（nginx 每个 location 必须有限流、`.env.example` 禁弱口令字面量、`backup.mjs` 必须 chmod）。
- **约束/证据层**：`tests/security*.test.ts` 与 `tests/proxy-headers.test.ts` 本轮只**追加**断言，未放宽/删除任何既有断言，也未改 `package.json` 的 `--test` 文件列表（新增断言落在已登记的 3 个文件内）。放行结论仍只认 `npm run verify -- --full` 的 `artifacts/` 证据包。
- **二次终审与收口（2026-11-10）**：独立终审 2 未再发现阻断/高危；据其意见补齐：逐跳端口收紧改为 opt-in（入口、图片代理、联盟网关、自定义端口采集源不再误拒；`shortlink.ts` 入口保持兼容、`linkcheck.ts` 逐跳同步）、IPv4-compatible/SIIT/NAT64 变体、登录 `next` 全链路续传（含「换个邮箱」）、`withNext` / `isOversizedRequest` / `readTextLimited` 的运行时断言、无流回退分支 2MB 断言。
- **存量数据兼容性实测（只读）**：`SELECT target_url FROM post_links` 共 39646 条，统计 `explicitPort=0 / userinfo=0 / invalidOrTrailingDot=0`，新的 URL 结构闸门不会把现有转链打成 403（命令见交付包）。
- **未覆盖项（如实列出）**：DNS rebinding 的 IP pinning、backup sidecar 降权、HTTPS 强制、`security-status` / `push-subscribe` 鉴权、`CSP_REPORT_ONLY` 探针口径、CI 供应链与镜像扫描均需人批准或真机验证；本机无 Docker，nginx 模板未跑 `nginx -t`；放行结论以 `artifacts/verify-*.json` 为准。

---

## #15  多 agent 上线评审：订阅推送规则的复核与收口（2026-11-10）

- **团队**：1 独立评审 agent（只读代码评审）+ 2 只读探查 agent（未覆盖项 / 合规证据链）+ 1 监督 agent（复核其它 agent 的结论、越权与漏报）。4 个 agent 均未修改文件、未输出 `.env.local` 任何密钥值。
- **监督复核纠正了两条结论**：① 评审 agent 的「A1 暂停规则反而收全站」为**误报**——工作树已由并发会话新增 `getAllPushRules()`（含已暂停规则）并接入分发，`getEnabledPushRules()` 只剩统计用途；② 合规 agent 的「guard 引用两个不存在的日志」为**误报**——`verify-output.log` / `dev-restore.log` 真实存在（列目录时被工具过滤）。合规 agent 的 B1（缺文件级 diff）、B2（证据只锚 HEAD 不锚工作树）成立。
- **监督 agent 补出的真阻断 S1**：`src/lib/queries.ts` 的 `savePushSubscription` 原为 `INSERT OR REPLACE`，`/api/push/subscribe` 对匿名请求写 `userId: 0`；已绑定用户的设备被匿名重订阅后会降级成 `user_id=0`，分发查不到该用户的规则 → **全站全量误推**，且 `REPLACE` 会重置行 id/时间。已改为 `ON CONFLICT(endpoint) DO UPDATE`，匿名时保留原 `user_id` 与密钥，仅登录态才更新绑定。
- **本轮同时修掉**：M1（upsert 与 20 条上限冲突）、S2（Server Action 靠 `NEXT_REDIRECT` 异常截断，改为显式 `if/else`）、S4（未登录按钮文案改为「登录后订阅本频道」+ `isSafeSlug` 卡 redirect）、M5（频道页表单带 `page`，回跳保留分页）、L1（非法 id 给 `?error=id` 回执）、L2（删/停规则补限流）、L3（最低价 <0.01 归 null）、H1（设置页明示「需站长启用 Web Push 通道」「站长通道过滤会叠加」）。
- **补上的自动化覆盖**：`tests/push-subscriptions.test.ts`（DB 层 5 例：匿名不降级、登录可更新绑定、分发含暂停规则、upsert 更新门槛、越权删停无效）、`e2e/notify.spec.ts`（浏览器层 2 例：设置页与频道页订阅入口；实测 2/2 通过）。`package.json` 的 `npm test` 追加新测试文件。
- **未覆盖项实测结论**：`.env.local` 存在但 `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` / `NEXT_PUBLIC_VAPID_PUBLIC_KEY` / `VAPID_SUBJECT` **四键全缺**（只核键名、未读值），真机 Web Push 四步验收在本机无条件完成，必须由人配好密钥、HTTPS 域名与真实设备后执行。既有 3 张视觉基线实测 3/3 失败，差异来自数据漂移（首页像素差约 0.17），与本轮改动无关；**未擅自重生成基线**，否则会把当前数据状态固化成新期望，命令为 `$env:VISUAL="1"; npx playwright test --project=visual --update-snapshots`。
- **仍未修、交人决定**：S3（并发 add 可突破 20 条上限 / lost update）、S5（VAPID 公钥口径不一致时 401/403 被静默吞）、M2（全被规则过滤仍记「成功」日志）、S6（`scripts/verify.mjs` 的 evidence 无 `changedFiles`/`diffSha256`/`worktreeDirty`，属第 6 节资产需人批准）。以上均不阻断本轮功能，但会在多实例/真机推送场景暴露。
- **AI 不得代做的部分**：L0 逐行审签、信任阶梯评定、`verify.mjs` 证据模型改造、真机 Web Push 验收、视觉基线是否重生成。



