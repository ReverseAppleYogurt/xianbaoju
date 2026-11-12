# BUG 经验录

> 按**根因模式**组织，不是按时间流水账。每条都来自本项目实测，附现象 → 根因 → 修复 → 可复用规则。
> 目的：下次遇到相似症状时，先查这里，别再花一轮做同样的实验。
>
> 维护：新增经验写进对应分类；被证伪的假设**不要删**，标注「❌ 已证伪」并留数据——它比结论更值钱。
> 相关：`docs/会话交接.md` 的「踩坑清单」是早期流水账，本文件是它的结构化版本。

---

## 速查：最容易重复踩的 6 条

1. **改了函数签名，一定要 grep 全部调用点**——本项目两次「修好了但没生效」都栽在这。
2. **测量前先确认工具行为**——`Invoke-WebRequest` 会自动解压并剥离 `Content-Encoding`，看起来像「服务器没压缩」。
3. **`noModule` 脚本现代浏览器不下载**，算首屏 JS 时别把它算进去。
4. **先 `EXPLAIN QUERY PLAN` 再调 SQL**——一次索引列序修正带来 12.8× 收益，胜过所有代码级优化。
5. **Windows 上用 `Start-Process` 起常驻服务一定会挂**，用 `Win32_Process.Create`。
6. **并行 agent 必须文件独占**——并发写同一文件会产生互相覆盖 + 语法错乱的中间态。

---

## 一、「改了但没生效」：假实现与调用方遗漏

这是本项目最贵的一类 bug：代码看起来有、测试也可能过，但真实路径从未走到。

### 1.1 价格豁免只改了签名，没改调用方（v0.9.5 → v0.9.9 才真修）

- **现象**：`dedupe.ts` 加了「两边价格差 >15% 不判重」，但「同款更好价」仍被丢。
- **根因**：`ingest.ts` 调 `findDuplicate()` 只传 3 个参数，候选池也只存 `{ id, title }` 没有 `price`。规则在真实入库路径上**从未生效**，只有「标题数字集合不相交」在兜底。
- **修复**：`getRecentTitles` / `getSimilarTitles` 都带 `price`，`ingest.ts` 传 `{ price: item.price ?? null }`。
- **暴露方式**：写路径集成测试（`tests/ingest.test.ts`）的「相似度 0.88 但价格 29.9/19.9 都应入库」用例。
- **规则**：给函数加**可选参数**时，必须 grep 所有调用点并确认「新参数在真实路径上有值」。可选参数不会让 tsc 报错，是最危险的兼容变更。

### 1.2 SMTP「配了反而收不到信」

- **现象**：配了 `SMTP_HOST` 后页面跳 `?sent=1` 提示「请查收邮件」，但信从未发出，用户永远无法登录。不配反而会明确拒绝登录。
- **根因**：`login/actions.ts` 只 `console.log("已生成验证码…（请配置 SMTP 发信）")` 就 `redirect`，**没有发信实现**。
- **修复**：`src/lib/mail.ts`（nodemailer，465 隐式 TLS / 其余 STARTTLS，三重超时），失败 `?error=send` 并打日志。
- **规则**：任何「检查环境变量存在 → 走成功分支」的代码都是可疑的。开关必须验证**两种取值的端到端行为差异**，不能只看分支是否命中。

### 1.3 seed 判空点在默认值写入之后

- **现象**：新库总带演示数据，或 `SEED_DEMO=1` 永远不生效。
- **根因**：`createStore()` 在 `ensureDefaults()` **之后**才 `SELECT COUNT(*) FROM channels`，此时内置频道已写入，恒 >0。且 `purgeDemoOnce()` 在 seed 之前已把 `demo_purged` 置位。
- **修复**：`ensureDefaults` 之前记 `freshDatabase` → 迁移 → 默认 → 按需 seed → purge 幂等兜底。
- **规则**：「是不是空库」必须在**任何写入之前**判断；一次性标记（purge flag）与它清理的数据，顺序不能反。

### 1.4 风控被记成「成功但 0 条」

- **现象**：博主频道长期空着，后台显示健康。
- **根因**：微博接口 Cookie 失效时返回 HTTP 200 + `ok:-100`，`statuses` / `data.list` 为空，代码直接返回空数组，`source_runs` 记 `ok:true, added:0`。
- **修复**：`ok === -100` 显式抛错；搜索空结果也区分「真无结果」与「被风控」。
- **规则**：**HTTP 200 ≠ 业务成功**。有 `ok` / `code` 字段的第三方接口必须校验该字段；「空结果」与「失败」在监控里必须是两种状态。

---

## 二、测量方法错误 → 结论全错

### 2.1 「Next 16 移除了内置 gzip」是误判（已更正）

- **错误结论**：生产 HTML 未压缩，必须配 nginx gzip，还写进了 README 和 CHANGELOG。
- **真因**：`Invoke-WebRequest` 自动解压并**剥离** `Content-Encoding` 响应头，看起来像服务器没压缩。
- **复核**：`curl -s -o NUL -D - -H "Accept-Encoding: gzip"` → 实际返回 `Content-Encoding: gzip`，首页 162KB → 25.7KB（6.3:1）。
- **规则**：验证响应头/压缩/传输字节一律用 `curl -D -`，不要用会自动解压的客户端。

### 2.2 首屏 JS 191KB 是虚高

- **误判**：把 10 个 `<script src>` 全部下载求和 = 191.6KB gzip。
- **真因**：其中 39.6KB 的 core-js polyfill 带 **`noModule`**，现代浏览器根本不下载；真实 152KB，且 122KB 是 react-dom/Next runtime 的框架底线。
- **规则**：统计首屏资源时先过滤 `noModule` / `media` 不适用的标签；拿浏览器 Network 面板或条件属性做二次核对。

### 2.3 「每个 client 边界都很贵」是错的

- **实验**：移除全站 `WorkCurtain`（一个 client 组件），flight 从 60,484 → 60,343 B，**只降 141 字节**。
- **后续**：把 25 个 `SideLink` + `WorkCurtain` 改成 Server 组件 + 事件委托，首屏 JS 只省 **472 B（0.3%）**（组件合并进共享 chunk，事件委托代码又补回来）。
- **规则**：client 边界的固定开销可忽略，别为它做架构改造；保留改造的理由只能是「hydration 实例数」而非体积。

### 2.4 全文搜索 17 秒，归因错了一次

- **初判**：`fts_rank()` 是 JS 回调，9467 行命中 = 9467 次回调，所以慢。
- **实测**：9534 行全算 BM25 只要 **63ms**。
- **真因**：`WITH hits AS (...)` 的 CTE 被 SQLite **内联**，`matchinfo()` + `fts_rank()` 在 COUNT 与 SELECT 里重复求值。
- **修复**：`AS MATERIALIZED` 强制物化 + 计数走 `FTS_HITS_CTE(false)`（只取 docid 不算分）→ **17s → 251ms**。
- **规则**：性能归因必须先量化再动手；SQL 慢先看 `EXPLAIN` / CTE 是否被内联，不要凭「回调次数」猜。

### 2.5 估算体积不如逐段拆 HTML

- 曾估算 `data-tooltip` 占 45KB，实测只有 **9.4KB**（正文早已截到 80 字）。
- 逐段拆解后才发现真正的大头是 **`srcSet` 115KB（37%）**。
- **规则**：写脚本按标签/属性统计字节与占比，不要按「每条大约多少字」外推。

---

## 三、框架机制：三次实验证伪，别再试

| 实验                                                       | 结果                                         | 结论               |
| ---------------------------------------------------------- | -------------------------------------------- | ------------------ |
| Feed 拆成 Server 列表 + 极小 client 交互层                 | 首页 111.5 → **141 KB**，flight 66 → 83.7 KB | ❌ 反向恶化 +29KB  |
| Server 组件**内部自己取数**（items 完全不经过 props 边界） | flight 90.2 → **105.2 KB**                   | ❌ 仍涨 15KB       |
| 最简页面 `/about`（零业务数据）                            | flight 仍有 **60.5 KB**（dev）               | 框架基线，不可压缩 |

- **根因**：Next 15/16 的 RSC flight 序列化的是**整棵组件树的渲染结果**，Server Component 的输出本身就是 flight 数据，Next 把同一份树既序列化进内联脚本又渲染成 HTML。这是 App Router 的固有机制，不是「多传了一份 props」。
- **量化结论**：生产首页 gzip 后 25.7–33 KB，其中 RSC flight 是框架固定成本；`108KB → 60KB`（未压缩）**不可达**。
- **规则**：体积优化先看 **gzip 后传输字节**（用户实际下载），不要盯未压缩 HTML。cjx8 的 10KB 来自「PHP SSR + jQuery、零 hydration」，要追平只能放弃 React hydration，代价是 SSE / 预览 / 已读 / 长按全部重写。

---

## 四、性能反直觉

### 4.1 srcset 占 HTML 37%，gzip 后只省 11%

- **现象**：生产首页 307KB，其中 `srcSet` **115KB**；单个 `<img>` 标签 4,292 B，而纯文字只有约 200 B。
- **根因**：`next/image` 为一张 **CSS 锁死 40×40** 的缩略图生成 16 个响应式候选宽度，每个把 265B 的代理 URL 重抄一遍。
- **修复**：`src/lib/thumb.ts` 的 `thumbSrc()` 只取一个 `w=96`（覆盖 2× 屏），保留 optimizer 降采样、去掉 srcset；白名单外仍走原图。
- **实测**：HTML 307 → 186KB（-39%），gzip 33.2 → 29.6KB（**仅 -11%**）。重复 URL 压缩率极高，真正收益是浏览器解析量与 DOM 内存。
- **规则**：固定尺寸的小图不要 `next/image` 的响应式 srcset；先量 gzip 后字节再决定优化值不值。

### 4.2 索引缺最左列 → OFFSET 线性退化

- **现象**：`offset 9000` 首页列表 64ms，库越大越慢。
- **根因**：`idx_posts_pin_time(is_pinned, published_at)` 缺 `status` 前缀，`WHERE status='published'` 用不上索引 → 回表 + `TEMP B-TREE` 排序。
- **修复**：`idx_posts_status_pin(status, is_pinned DESC, published_at DESC, id DESC)` + 版本化迁移 v1 重建老库。
- **实测**：offset0 9.37→0.73ms（12.8×）、offset9000 64.3→6.1ms（10.5×）、生产 TTFB 37→27ms、深页与首页持平。
- **规则**：联合索引的**最左列必须是 WHERE 的等值条件**；`CREATE INDEX IF NOT EXISTS` 对已存在的索引不生效，老库必须靠迁移 `DROP + CREATE`。

### 4.3 sql.js 的写放大：416×

- **现象**：21MB 库、39 个源每天约 265 轮，落盘约 2GB/天且随库线性恶化。
- **根因**：`sql.js` 是内存库，**每次 `flush()` 都 `db.export()` 整库序列化 + 全量写盘**（22.28MB/次）。
- **修复**：better-sqlite3 + WAL（每次 insert 53.5KB 增量），单条写入 6.53 → 0.231ms。
- **迁移策略**：写 `sqlite-driver.ts` 兼容层实现 sql.js 的 `exec()/prepare()/create_function()` 方法签名，让 96 处调用点**一行未改**；WAL 下 DB 持有真实文件句柄，测试 cleanup 必须显式 `closeStore()`，否则 Windows 删临时库 `EBUSY`。
- **规则**：换引擎优先做兼容层而不是全量重写；单文件库迁移后，所有 `copyFileSync` 式备份要改成 SQLite 在线备份 API（否则漏掉未 checkpoint 的 WAL 数据），统计脚本也要用能读 WAL 的驱动。

### 4.4 50 条/页反而划算

- 未压缩 111.5 → 152.9KB（+37%），但 **gzip 22.1 → 25.7KB（仅 +16%）**，信息量 2.5×。长 HTML 压缩率更高（6.3:1）。
- **规则**：信息密度与传输字节不是线性关系，别用「条数」直接推断体积。

---

## 五、外部依赖与平台陷阱

### 5.1 `next/image` 白名单外图床 → 整页渲染中断

- **现象**：接入 optimizer 后，含新增栏目的频道（baicai / zhuanke / xiaodigu）整页空白，只输出骨架屏。
- **根因**：新源图片来自 `mf927.com`，不在 `remotePatterns` 白名单，`<Image>` 在开发模式**直接抛错**，把列表渲染打断。
- **修复**：`src/lib/image-hosts.ts` 单一来源导出白名单 + `canOptimize(url)`，白名单外（含 http / 非法 URL）一律回退原生 `<img>`。
- **规则**：采集源随时带来新图床，**组件必须先判断再决定渲染方式**，不能让一张图拖垮整页。同时 `remotePatterns` 绝不能写 `hostname: "**"`——optimizer 是服务器代取 URL，通配等于 SSRF 代理。

### 5.2 Windows 作业对象（本次「localhost 拒绝连接」的根因）

- **现象**：dev 打出 `Ready` + 一次 health 后就消失，反复出现 `localhost 拒绝连接`。
- **根因**：`Start-Process` / `spawn(detached)` 起的子进程仍属于调用方 shell 的 **Windows Job Object**，shell 一退出作业关闭，dev 跟着死。
- **修复**：`Invoke-CimMethod -ClassName Win32_Process -MethodName Create`，进程挂在 WmiPrvSE 下不属任何会话作业。实测新 dev 在启动它的 shell 退出后跨 shell 连续 10 秒仍 200。
- **规则**：所有「后台常驻」进程统一用 `npm run dev:safe` / `scripts/dev-restart.ps1`，不要在工作区脚本里自己 `Start-Process` 重启 dev。

#### 5.2b WMI 只解决作业对象，挡不住外部强杀（v0.9.12 复测）

- **现象**：守护用 WMI 常驻、实测能自动恢复 dev，但约 20 分钟后整站又挂；`dev.err.log` 最后是 `^C`，`.next` 下同时出现新的 `standalone`/`server`（说明 IDE 又跑了一轮完整构建）。
- **证据**：守护锁里的 PID 仍写着旧值但进程已不存在，结构化日志停在 `watch_start`、**没有 `dev_down` / `dev_recover_failed`**——即守护是在 dev 还健康时被外部 `^C` / `taskkill /F` 强杀，不是正常退出（正常退出会走 `finally` 清锁）。
- **结论**：WMI 能摆脱调用方 shell 的作业对象，但**挡不住 IDE 构建流程的进程清理 / 通配 taskkill**。守护自身也需要被守护。
- **应对**：
  1. 运维巡检用 `npm run dev:watch -- -Once` 或「锁文件 PID 是否存活」做外部心跳，不要假设守护一定在；
  2. 发现服务不可达时直接 `npm run dev:safe`（它同时清残留 build 与 `.next/lock`），再重新拉起守护；
  3. 根因是 IDE 后台周期性触发 `npm run build`（进程链：`CodeBuddy CN.exe → utility node service → %TEMP%\*.ps1 → npm-cli.js → cmd /c next build`）。能在 IDE 里关掉这个后台任务才是断根；项目侧 `constraints.json` 的「dev 运行时禁止 next build」目前只有 manual 声明、无机器门禁。
- **规则**：**故障恢复机制本身也要有存活检测**。给守护加单实例锁 ≠ 守护不会被杀；验收时要检查「锁里的 PID 是否还活着」，而不只是「锁文件是否存在」。

### 5.2c 全自动自愈：keeper + 登录自启（v0.9.13）

- **背景**：`watch-dev.ps1` 只能保 dev，保不住自己。日志证据：22:17 有 `dev_recovered`，22:26 dev 消失却**没有** `dev_down`——守护是在 dev 健康时被外部强杀的，`finally` 没机会清锁。
- **做法**：`scripts/autostart-dev.ps1` 单进程 keeper（默认单次；`-Loop` 每 20s 探一次、连续 2 次失败才调 `start-dev.ps1`），`scripts/register-dev-autostart.ps1` 写 `HKCU\...\Run` 并用 WMI 立即拉起。
- **为什么不用计划任务**：Medium 完整性会话下 `schtasks /create` 直接 `Access is denied`（实测），要提权；HKCU Run 不需要。
- **踩坑（已证伪的写法）**：keeper 里再 spawn `watch-dev.ps1` → 从 WMI 隐藏控制台嵌套 `powershell -File` 起的子进程 1 秒内收到 `^C`，日志只留一行 `watch-dev start` 就没了。**结论：守护链里不要嵌套 PowerShell 子进程，一个 keeper 自己探活即可。**
- **锁的正确校验**：只看「锁文件存在」或「PID 存活」都会被 PID 复用骗过，必须读 `Win32_Process.CommandLine` 匹配脚本名。
- **故障注入实测**：只杀 dev → 40s 恢复；同时杀 keeper+dev 再执行注册表里的自启命令 → keeper 起、两次探测后 dev 恢复（约 30s）。
- **规则**：自愈链每加一层都要单独做故障注入（杀那一层），否则你只是把一个会死的进程换成了两个。

### 5.3 safe-delete shim 与 `.next/lock`

- 环境的 node shim hook 了 `fs.rmSync` / `unlinkSync` 改走回收站，Next 启动时清理 `.next/dev/static/development` 失败 → 启动即崩。用原生 `cmd /c rmdir /s /q` / `del /Q` 绕过。
- `next build` 被 `taskkill /F` 强杀后 `.next/lock` 残留，且**没有任何脚本负责清理**；build 与 dev 共用 `.next` 会争锁，卡住的 build 让页面请求超时（实测 `/c/peiqi` 连续 2 次超时，杀掉卡住 27 分钟的 build 后立即恢复）。
- **规则**：跑 `npm run build` / smoke / contract 前先停 dev 与守护；清理脚本必须在无 build 进程时才删锁。

### 5.4 PowerShell 5.1 的编码陷阱

- 无 BOM 的 UTF-8 `.ps1` 被按 **ANSI** 读取：中文注释导致 `Parser::ParseFile` 报 4–6 处语法错（`&&` 被当成语句分隔符、字符串缺终止符），重定向日志变乱码。
- **规则**：`scripts/*.ps1` 全部写**纯 ASCII**；避免 `$HOME` / `$host` / `$input` / `$PID` 等只读自动变量；验证语法用 `[System.Management.Automation.Language.Parser]::ParseFile` 而不是直接执行。

### 5.5 其它平台细节

| 陷阱                                                                                 | 正确做法                                                     |
| ------------------------------------------------------------------------------------ | ------------------------------------------------------------ |
| `node --experimental-strip-types` 不支持**参数属性**（`constructor(readonly x: T)`） | 改成显式字段 + `this.x = x`                                  |
| `db.export()` 会关库重开，`create_function` 注册的函数全丢                           | flush 后 `registerFtsFunctions()`；迁移到 WAL 后不再有此问题 |
| sql.js 只有 FTS3/FTS4，`USING fts5` 报 `no such module`                              | FTS4 + `matchinfo(t,'pcnalx')` 自己算 BM25                   |
| FTS4 列限定只对**裸 token** 生效，`title:"京 东"` 静默返回 0 命中                    | 用 `FTS_WEIGHTS` 加权，别用列限定短语                        |
| `JSON.stringify` 不转义 `<`，标题含 `</script>` 可闭合标签                           | JSON-LD 输出前 `.replace(/</g,"\\u003c")`                    |
| `Invoke-WebRequest` 对无 charset 的 JSON 按 Latin-1 解码，中文源名像乱码             | 用 `npm run db:stats` 或浏览器核对                           |
| TS/Node ESM 不做扩展名补全，`import "./schema"` 在单测里 `ERR_MODULE_NOT_FOUND`      | 测试用 `tests/support/loader.mjs` 解析钩子                   |
| Windows `node_modules/.bin/next` 是 sh 脚本，`spawn` 直接 ENOENT                     | `process.execPath` + `next/dist/bin/next`                    |

---

## 六、数据正确性

| Bug                                                    | 根因                                                                                     | 修复                                                                                                                              |
| ------------------------------------------------------ | ---------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| 「今日入库」跨时区偏 8 小时                            | SQL 用 SQLite `date('now','localtime')`（吃进程 TZ），写入用站点时区 `stampMinutesAgo()` | JS 侧算 `${stampMinutesAgo(0).slice(0,10)} 00:00:00` 作为**参数**传入                                                             |
| 删帖留孤儿行                                           | `deletePost()` 只删 posts / post_links / comments                                        | 补删 `link_clicks` / `favorites` / `read_marks` / `push_logs` 的 `post_id`                                                        |
| `q="%"` / `q="_"` 搜出全库                             | LIKE 通配符未转义                                                                        | ESCAPE 转义；`q=""` 不过滤                                                                                                        |
| `page=2.5` 与相邻页重叠                                | OFFSET 变小数被 SQLite 截断                                                              | `Math.floor` 归一化（页面层 + 查询层各一层）                                                                                      |
| `parseStamp("2026-02-31")` 变成 03-03                  | `Date.UTC` 静默归一化                                                                    | 反解比对年/月/日，不一致返回 `Invalid Date`                                                                                       |
| 最高效的源被标红                                       | 用**累计** `ok_runs/total_runs`，历史故障永远算进去（实测误报 5 个）                     | 改「最近 10 轮」，样本 <3 轮不下结论 → 误报归零                                                                                   |
| 翻页采到的老帖标「刚刚」、未来时间钉顶                 | 丢弃来源发布时间，`stampMinutesAgo(0)` 兜底                                              | `RawItem.publishedAt` 全链路 + `resolvePublishedAt()` 校验格式合法且不晚于 now                                                    |
| 伪造京东直达链接                                       | `safeLink` 把非白名单域名替换成 `https://www.jd.com`                                     | 丢弃该 link（误导用户 + 点击统计失真）                                                                                            |
| tooltip / meta description 里带「来源：… 抓取时间：…」 | 入库时把模板拼接进 `content`，而详情页已用字段单独渲染                                   | 入库只存纯正文；`html.ts` 的 `stripTemplateLines()` 兼容存量数据；不批量 UPDATE（会触发 FTS 触发器，独立脚本没注册 `cjk_tokens`） |

---

## 七、工程流程与协作

### 7.1 验证脚本自身会制造故障

- 工作区 15+ 个脚本统一「杀 3000 → 同步 build → 起 3001 → `Start-Process` 重启 dev」；其中 **4 处只杀不恢复**、**6 处 build 失败 `exit 1` 不恢复**，互相并发时第二个脚本的 Kill-Port 会杀掉第一个刚拉起的 dev。
- 日志有三种落点（项目根 / `%TEMP%` / 未创建），排查时查错路径以为「日志丢失」。
- `final_verify.ps1` 引用不存在的 `scripts/dev-daemon.mjs`，且 prettier 报错被 `| Out-Null` 吞掉 → 「守护进程」从未落地、无告警。
- `quick_build_verify.ps1` build 失败仍会 `next start -p 3001` 用半损坏的 `.next` 起服务 → **假绿**。
- **规则**：验证脚本必须 `try/finally` 恢复 dev；build 失败不能继续起服务；日志单一落点；吞掉的错误输出要有兜底检查。

### 7.2 并行 agent 必须文件独占

- 本次 `guardian` 与我并发写 `start-dev.ps1`，产生「中文注释 + Start-Process」与「ASCII + WMI」互相覆盖的中间态，`ParseFile` 报 6 处语法错。
- **规则**：派任务时给每个 agent 明确**独占文件列表**；发现并发覆盖后由主 agent 一次性重写为最终版；agent 交付后复核文件内容与语法，不能只信汇报。

### 7.3 写路径零测试覆盖的代价

- 早期 38 例测试全是纯函数，最贵的 `ingest` / `fetchers` / `queries` 没有回归保护 → 十几个采集 bug 陆续手工发现，包括 1.1 的「改了签名没接上」。
- **规则**：修采集/入库 bug 时同步补一个**独立临时库、不联网、跑完删库**的集成测试；本次补 10 例（38 → 48 → 55），并新增 `tests/support/loader.mjs` 解析钩子。

### 7.4 文档数字会静默过期

- README 曾同时过期：测试数 31 / 38 / 52、源数 10 / 15 / 39、smoke 条数、CI 描述、测试文件数。
- **规则**：改 `package.json` 的 test 文件列表、源数量、路由数量时，同步 grep README / `docs/上线清单.md` / `docs/质量检查.md` / `docs/会话交接.md`。

---

## 八、改动后验证顺序（避免自伤）

1. `prettier` / `eslint` / `tsc --noEmit` / `npm test` —— 不碰 `.next`，安全。
2. **生产构建与 18 路径回归**：先停 dev 与守护，跑完由 `dev:safe` 恢复；不要在 dev 运行时跑 `next build`。
3. 实测而非推断：体积用 `curl --compressed`，SQL 用 `EXPLAIN QUERY PLAN`，进程用完整命令行 + 祖先链，服务用跨 shell 多次 health。
4. 守护类改动必须做一次**故障注入**：杀掉 dev → 计时观察自动恢复 → 确认新进程在启动它的 shell 退出后仍存活。
5. 并行 agent 交付后：逐文件复核 + 语法解析 + 幂等分支实测，再合并结论。

---

## 九、联盟转链（2026-11-08，v0.9.14 / v0.9.15）

### 9.1 「链路上线了」≠「按钮点得着」

- 详情页 `src/app/(site)/p/[id]/page.tsx` 只渲染 `post.links[0]`，而 `getPost` 按 `id ASC` 排序，`ingest` 又先写采集原链、后写转链行 → **转链结果永远排在第二条**，页面上完全不可见；三平台转链、`subUnionId` 归因、限流预算全部白做。
- **规则**：任何「新增一条链接 / 图片 / 行」的改动，先确认渲染层取的是哪一行（`links[0]`、`images[0]`、`ORDER BY` 是什么），再决定是「插新行」还是「原地升级」。详情页这种单按钮位，正确做法是 `UPDATE` 同一 `(post_id, raw_url)` 行。

### 9.2 安全规则会吃掉自己的收益

- `/go/[id]` 把 `u.jd.com` 一律当上游归因拦回详情页（本意是防上游残留），而京东联盟 `clickURL` 的常见形态**就是** `u.jd.com/xxxx` → 自家收益被自家规则拦死。
- **规则**：用 URL 形态判断「可信 / 不可信」必然误杀。正确做法是加**来源标记**（本次 `post_links.provider`），把判定改成「标记为空才拦」，并让 `/go`、`getLink`、`ingest` 共用这个语义。

### 9.3 短链不是 302

- `u.jd.com/eGeOky3` 首次响应是 **200 + HTML 内 `location=…/jda?…`**，再 302 到商品页；继续跟会被导到 `cfe.m.jd.com` 风控页。按「跟到最终 URL」实现的解析器只会拿到风控页。
- 实测 11 条短链：**可转链 6 / 五条非商品页**（PLUS 积分页、京粉加密券页、京东直播页、加密中间页 `middle-page-pro.pf.jd.com`）。约一半短链结构上无佣金可赚。
- **规则**：解析器「见到目标形态就停」，不要跟到终点；非商品页要能在日志里区分出来（`[非商品页]` vs `[解析失败]`），否则会误判成解析器坏了。

### 9.4 同步转链会拖垮入库

- 单帖 8 条短链最坏 8×9s；`/api/import` 一次 40 条 → 远超 `maxDuration=300`，worker 超时重试还会二次打网关。
- **规则**：任何「入库时调外部 API」的增强，必须有**单条 + 整批双层预算**（本次 5s/帖、8s/三平台），超预算的留空交给离线回填脚本补。

### 9.5 淘宝联盟不能照抄京东/拼多多

- 淘系取链接口按「权限包」发放，没有宇宙通用方法名；猜一个默认值只会在运行时 400。
- **规则**：不确定的外部接口名做成**必填环境变量**（缺则整体禁用），响应解析器按键名递归取值以兼容不同方法；宁可"没配就不工作"，也不要"配了静默调错接口"。

### 9.6 三类「看似成功」的假信号

| 假信号                                              | 真相                                                   | 规则                                         |
| --------------------------------------------------- | ------------------------------------------------------ | -------------------------------------------- |
| `git push` 在 `Start-Job` 里用 `$LASTEXITCODE` 判定 | 实际推送失败也报 True（本次 v0.9.14 tag 实际没推上去） | 远端状态只认 `git ls-remote` 的 SHA 比对     |
| `npm run build` 紧跟 `dev-stop.ps1`                 | 1.5s 内 `exit=1` 且无任何输出，等 5–10s 重跑即绿       | 已记 `docs/ci-suggestions.md` #5             |
| 回填脚本输出「三平台均未配置」                      | 其实是「这帖没有可转链接」                             | 降级日志必须区分「没配置 / 没匹配 / 调失败」 |

### 9.7 Windows 下写含中文的 `.ps1`

- 用 UTF-8 **不带 BOM** 保存时，Windows PowerShell 5 按 GBK 解析，中文串直接把脚本解析炸掉（报 `The string is missing the terminator`），且报错行号会偏到后几行，极难定位。
- **规则**：含中文的 `.ps1` 必须 UTF-8 **带 BOM**；或脚本保持纯 ASCII，把中文（提交信息、tag 注释、待追加文档）放到独立 UTF-8 文件，用 `git commit -F` / 字节级追加读入。

### 9.8 多角色 agent 复核确实能抓到阻断级 bug

- 本次五个角色（盈利模式分析 / 测试缺口 / 代码评审 / 约束监督 / 终审复核）共提出 3 个阻断级、8 个建议级问题，其中「转链结果不可见」「/go 拦掉自家收益」「商品直链不参与转链」都是**单测和 typecheck 全绿也发现不了**的逻辑断点。
- **规则**：功能"跑通"后必须再跑一次独立评审，且评审必须带 file:line 证据；终审要在修复后重跑，防止"改了一半"。


---

## 十、CSP 加固与 Trusted Types 实测（2026-11-09）

### 10.1 `style-src 'unsafe-inline'` 可以用 CSP3 细分替代

- **现象**：审计要求去掉 `style-src 'unsafe-inline'`，但全站 200+ 处 React `style={{...}}` 依赖它。
- **根因**：`style-src` 是 `style-src-elem`（`<style>` 元素）与 `style-src-attr`（`style` 属性）的合并回退，去掉回退不等于属性也不允许。
- **修复**：`style-src 'self'; style-src-elem 'self'; style-src-attr 'unsafe-inline'`；旧浏览器需要回退时设 `CSP_STYLE_COMPAT=1` 才在 `style-src` 里加回 `'unsafe-inline'`。
- **验证**：`next build` + `next start` + `curl -D -` 确认响应头；Playwright 访问首页/详情页无 console error。
- **规则**：CSP 指令有「回退」语义，细分指令只在支持 CSP3 的浏览器生效；不要把「策略文本里有 unsafe-inline」直接等同于「浏览器允许」。

### 10.2 Trusted Types 默认强制在 Next 16 生产可用，但必须实测

- **现象**：`require-trusted-types-for 'script'` 会不会拦 React 的 `dangerouslySetInnerHTML`（详情页正文 / JSON-LD）？
- **实测**：Next 16 生产构建 + 客户端导航 + 详情页，Playwright 收集 console error 为空，首页/详情页正文长度正常（2659 / 996）。
- **原因**：服务端 RSC 直接输出 HTML，客户端 hydration 复用 DOM，不重新执行 `innerHTML`；项目客户端没有其它 `innerHTML` 赋值。
- **结论**：默认强制 TT 安全；保留 `CSP_TRUSTED_TYPES=off` 与 `CSP_STYLE_COMPAT=1` 两个回退开关。
- **规则**：TT 兼容性不能靠框架版本猜，必须用生产构建 + 真实浏览器跑「首页 → 客户端导航 → 详情页」并收集 console error。

---

## 十一、Linux 侧配置文件必须是 LF（2026-11-11）

### 11.1 Windows 上传的 `/etc/cron.d/*` 带 CRLF，cron 静默不执行

- **现象**：生产站首页从 01:47 起不再更新；`/var/log/xianbaoju-worker.log` 只有首条手动触发记录，但 `systemctl status cron` 一直是 active。
- **根因**：从 Windows 上传的 `/etc/cron.d/xianbaoju` 每行以 `\r\n` 结尾。`cat -A` 显示 `SHELL=/bin/bash^M$`，cron 把 shell 解析成 `/bin/bash\r`（不存在），任务解析失败；`journalctl -u cron` 只留下 `(CRON) info (No MTA installed, discarding output)`，极易被当成正常输出。
- **修复**：`sudo sed -i 's/\r$//' /etc/cron.d/xianbaoju && sudo systemctl restart cron`。
- **验证**：`cat -A` 行尾只剩 `$`；每分钟 health 任务出现 `ok`；5 分钟后 `posts` 从 302 涨到 594，首页渲染出 07:20 的新数据。
- **规则**：上传到 Linux 的 `.sh` / `.service` / `.cron` / `.conf` 必须是 LF。用 FTP/SFTP 从 Windows 传文本文件后，先 `sed -i 's/\r$//'` 或 `dos2unix`，再用 `cat -A` 抽查行尾；cron 对 CRLF 不报明显错误，只静默失败。

---

## 十二、边界缓解与 bug 扫描（2026-11-10）

### 12.1 后台会话：短 TTL + 签发时间 + 绝对寿命

- **现象**：`zh_admin` 原本 7 天有效，且 payload 只有到期时间；cookie 泄露或同源 XSS 拿到会话后有 7 天窗口。
- **修复**：payload 改 `"<exp>.<iat>"`，`isAdmin` 同时校验签名、到期时间、`iat` 不晚于当前（+60s 时钟偏移）、`ADMIN_SESSION_MAX_HOURS`（默认 24h）绝对寿命；TTL 默认 12h，且与绝对寿命 `Math.min` 取小。
- **坑**：`ADMIN_SESSION_TTL_HOURS` 若配小数，`exp` 会带小数点，token 被 split 成 4 段 → 「登录成功但立刻掉线」。TTL 必须 `Math.round`。
- **规则**：会话安全三件套缺一不可——签名、过期、绝对寿命；只加 TTL 不加 `iat` 仍可被无限续期。

### 12.2 推送规则：只查 `enabled=1` 会把「全部暂停」误判成「从未配置」

- **现象**：`shouldNotify([])` 返回 true 是给「升级前从未配置规则」的老订阅者兜底；但分发查询只取 `enabled=1`，用户把规则全部暂停后查询结果为空，被当成「从未配置」→ 继续收全站，与 UI 承诺相反。
- **修复**：分发专用 `getAllPushRules()` 返回含 disabled 的全量规则；`matchesPushRule` 第一行就判 `enabled`，所以「有规则但全暂停」= 不推。旧的 `getEnabledPushRules` 保留但注明「仅展示/统计，勿用于分发」。
- **规则**：「空集合」在不同语义下含义相反（没配置 vs 全关），查询必须保留 `enabled` 字段，让判定层区分。

### 12.3 VAPID 公钥两套 env 口径必须双向对齐

- **现象**：README/设置页只让配 `NEXT_PUBLIC_VAPID_PUBLIC_KEY`，服务端 `sendWebpush` 只读 `VAPID_PUBLIC_KEY` → 后台显示就绪、每条推送都抛「未配置 VAPID 密钥」。反过来只配服务端变量时，前端订阅按钮又永远点不动。
- **修复**：服务端与前端都读 `VAPID_PUBLIC_KEY || NEXT_PUBLIC_VAPID_PUBLIC_KEY`。
- **规则**：同一个密钥存在「构建期内联」与「运行时读取」两种入口时，必须双向回退，否则只修一半等于没修。

### 12.4 非 HTML 上下文也要转义

- **现象**：钉钉/企微/飞书 markdown 直接拼帖子标题/正文，可注入 `[钓鱼](https://evil)` 或图片；HTML 邮件模板直接拼验证码。
- **修复**：新增 `mdSafe()` 转义 markdown 结构字符（含 `<`），邮件 HTML 用 `escapeHtml`。
- **规则**：XSS 只是「HTML 上下文注入」的子集；markdown/邮件/CSV/日志各有各的注入语法，按输出上下文分别转义。

### 12.5 推送通道 SSRF：测试接口与入库必须同一口径

- **现象**：`/api/push/test` 对 `server/webhook/url/endpoint/host` 逐个校验，后台新增通道只 `JSON.parse` 后入库；入库后每次采集都会真的 POST 出去，等于「测试入口安全、持久化入口裸奔」。
- **修复**：抽 `assertPushChannelConfig()`，测试接口与后台 action 共用。
- **规则**：凡是「让服务器主动请求外部地址」的能力，入口（测试）与持久化（入库）必须共用同一校验函数；只校验测试入口等于没校验。

### 12.6 部署自检脚本要能自解释

- **现象**：`status === 200` 的硬断言在 http→https 301/308 或 `CSP_REPORT_ONLY=1` 时全部失败，看起来像「安全头全丢」，实际站点正常。
- **修复**：3xx 单独以退出码 2 提示「跟随后重试」；CSP 同时读强制与 Report-Only 两个头；把 `x-csp-disabled` 纳入检查。
- **规则**：自检脚本的失败信息必须能区分「配置真的缺失」与「检查方式错了」。

---

## 十三、安全收口与并发交付（2026-11-11）

### 13.1 并发会话共享工作树：任何「当前状态」都必须现场复核

- **现象**：同一工作区有多会话并发改/提交，本轮 HEAD 连续变化 `3ebea1a → dcd134d → 2a87e1f → 0292ddb → a388523`；提交前 `porcelain` 从 0 涨到 41；`constraints.json` 被另一会话提交升级 L1；`format:check` 被并发新增的 `e2e/filters.spec.ts` 挡住。
- **根因**：工作树没有文件锁，多个 agent/人会话共用同一 git 工作区，状态天然漂移。
- **修复**：每轮开工/交付现场跑 `git log -1` + `git status --porcelain`；提交只 `git add -- <本轮明确路径>`，禁止 `add -A`；证据包记录 `gitCommit` 与冻结窗口；并发新增文件只做纯格式化，不纳入暂存区。
- **规则**：没有现场复核的「当前状态」一律不可信；交付必须写清哪些改动属于本轮、哪些属于并发会话。

### 13.2 `guard-verify.ps1` 不能同步跑：约 12 分钟工具超时会杀掉 build

- **现象**：同步执行 guard 在 `[6/9] 生产构建` 处被中断，`verify_exit=-1`；但 `manifest.json` 仍把 15 分钟窗口内**旧的** `verify-*.json` 当本次结果，出现 `verdict.ok=true` 与 `verifyExit=-1` 矛盾。
- **根因**：IDE 工具对单次命令有时长上限；guard 取证按文件修改时间取「最新」，不校验时间戳是否属于本次运行。
- **修复**：`Start-Process powershell -ArgumentList ... -RedirectStandardOutput` 后台启动，轮询最新 `guard-<stamp>/recovery.json`；判定前打开原始 `verify-*.json` 核对 `gitCommit`/`steps`，再看 manifest 的 `verifyExit`/`prohibitions`。
- **规则**：长构建一律后台 + 轮询；manifest 只是索引，不能只看 `verdict.ok`。

### 13.3 `.mjs` 里写 TS 类型注解：`npm test` 绿但 prettier 直接 SyntaxError

- **现象**：`scripts/verify.mjs` 写了 `function scrub(text: string)`，`npm test` 仍 195/195 绿，`prettier --check` 报 `SyntaxError: Unexpected token, expected "," (50:20)`，`format:check` exit 2。
- **根因**：`.mjs` 由 Node 直接解析、无 TS 转换；单测不覆盖该文件，所以「测试绿」是假信号。
- **规则**：改 `.mjs` 只看 test 等于自证；`npm run format:check` 是这类语法的唯一闸门。

### 13.4 `NODE_ENV` 单点降级：漏配一个变量就把公开口令/固定令牌带上公网

- **现象**：`auth.ts` 非 production 返回 `zihai2026`、`worker-auth.ts` 返回 `dev-local-only`、`csp.ts` 非 production 关闭 CSP；standalone/PM2 漏设 `NODE_ENV` 时整套防护静默失效，`security-status` 还返回 404 让人看不出来。
- **根因**：把「是否生产」当成唯一安全开关，dev 便捷值与生产默认值共用同一分支。
- **修复**：唯一豁免点 `insecureDevAllowed()`（`NODE_ENV=development` **且** `ALLOW_INSECURE_DEV=1`）；其余按生产口径；非生产也报 critical 但不阻断；CSP 只在真正的 `next dev` 关闭；登录验证码打印、预览隧道、采集脚本同步该口径。
- **规则**：安全默认值只允许「显式双条件」豁免，不能用「非生产」当放行。

### 13.5 E2E 凭据在 webServer 与测试进程之间不共享

- **现象**：`playwright.config.ts` 的 `webServer.env` 只作用于 server 子进程，`e2e/admin.spec.ts` 读测试进程自己的 `process.env`；两端各自回退 `zihai2026` 才「碰巧对齐」。只改一端必红；本地 `reuseExistingServer: true` 还会复用旧凭据的常驻服务。
- **修复**：config 顶层 `Object.assign(process.env, creds)` + `webServer.env` 双注入同一组 `randomBytes`；`e2e-server.mjs` 与 `admin.spec.ts` 缺失即 fail-fast；`reuseExistingServer=false`。
- **规则**：跨进程凭据必须有单一生成点并双注入，不能靠两端相同的 fallback 字面量。

### 13.6 URL 白名单只比 hostname 会被 userinfo/端口/编码绕过

- **现象**：`isAllowedUrl` 只看 `url.hostname`，`https://evil@jd.com/x`、`https://jd.com:8080/x`、反斜杠与 `%2f` 变体都能通过；`/go` 再把 DB 原串直接交给 `Location`。
- **修复**：结构闸门（协议 / userinfo / 与协议匹配的端口 / IP 字面量 / 控制字符 / 反斜杠 / hostname 结构）并返回归一化 `url.href` 再 302；逐跳端口收紧做成 **opt-in**，只给跟随不可信 302 的采集/短链/失效检测开启。
- **规则**：白名单必须校验结构并输出归一化值；通用收紧要按调用点 opt-in，避免图片 CDN/联盟网关/自定义端口源被误杀。

### 13.7 CSP 探针把 Report-Only 报成「已强制」

- **现象**：`securityFlags.csp` 只调 `cspEnabled`，`CSP_REPORT_ONLY=1` 时页面完全不阻断，探针仍 `csp:true`。
- **修复**：`csp = cspEnabled && CSP_REPORT_ONLY !== "1"`；灰度只记 **warn**，因为 critical 会被 `SECURITY_STRICT=1` 直接拒绝启动。
- **规则**：探针必须区分「已生成」与「已强制」；灰度开关的告警级别不能把灰度本身打死。

### 13.8 部署脚本不在 verify 的 10 步里

- **现象**：`deploy/setup-server.sh`、`preview-tunnel.ps1`、`docker-compose.yml` 改动后 `npm run verify -- --full` 仍 10/10，但不代表部署行为正确；`certbot` 失败若直接 `exit 1` 会跳过 cron 安装，形成「纯 HTTP 在跑却没有采集/拨测」的半部署。
- **修复**：shell 用 `bash -n`、PowerShell 用 `[Parser]::ParseFile` 做语法闸门；证书/nginx 校验失败先装 cron 再中止；真机验收落到 `deploy/verify-deployment.sh`（`check` 必检、`todo` 待落地）。
- **规则**：部署脚本改动必须在交付里标注「不在外循环覆盖范围」，并用真机脚本验收。

### 13.9 `constraints.json` 的 rules 只允许人改

- **现象**：用户说「全批准」，但 `AGENTS.md` 第 0 节仍写「rules 数组只允许人类修改」；#12 先例也是人批准外循环资产、rules 仍由人维护。
- **规则**：「全批准」不等于授权 AI 改 `rules`/`trustLadder`；AI 只给可粘贴文本 + `scan` 扩展建议，阶段升级由人提交（本次人自己提交 `0292ddb` 升 L1）。

### 13.10 多会话共享工作树：改完立刻提交，否则会被覆盖

- **现象**：本地把 `csp.ts` 改成「TT 默认强制」后，另一会话提交了同名文件的旧版本，工作树被改回「TT 默认关闭」。
- **规则**：多 agent / 多会话共享工作树时，改完要立即 `git add` 明确文件并提交；验证前先 `git show HEAD:file` 确认落盘版本，不能只看自己上一轮写的内容。

