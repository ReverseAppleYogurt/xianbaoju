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
