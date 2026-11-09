const g = globalThis as unknown as { __zhxbHooks?: boolean };

export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  if (process.env.NEXT_PHASE === "phase-production-build") return;

  if (process.env.NODE_ENV === "production") {
    const { securityConfigIssues } = await import("./lib/security-config");
    const issues = securityConfigIssues();
    if (issues.length) {
      // 只打 code/level：启动日志可能被 docker logs / 日志采集转发，不能带密钥或完整文案
      console.error(
        JSON.stringify({
          event: "security_config_incomplete",
          issues: issues.map((issue) => ({ code: issue.code, level: issue.level })),
        })
      );
      if (process.env.SECURITY_STRICT === "1") {
        console.error("[security] SECURITY_STRICT=1 且安全配置不完整，拒绝启动");
        // 通过 globalThis 访问：Next 会把 instrumentation 也编译到 Edge，
        // 静态写 process.exit 会触发「Node API not supported in Edge Runtime」并破坏产物。
        (globalThis as { process?: NodeJS.Process }).process?.exit(1);
      }
    }
  }

  const { startScheduler } = await import("./lib/scheduler");
  startScheduler();

  // 顺手把搜索建议的词频词典建好（约 250ms，放在启动期而不是第一次联想请求里）
  const { warmSuggest } = await import("./lib/suggest");
  void warmSuggest();

  // 启动时清一次历史明细（默认保留 30 天）：这三张表只增不减，
  // 而 sql.js 每次落盘都是整库重写，明细膨胀会直接推高每次写入成本。
  // 单实例部署下每天至少重启一次，够用；不重启的场景可另配 `npm run db:prune` 定时跑。
  void import("./lib/queries")
    .then(({ pruneOldRecords }) => pruneOldRecords(30))
    .then(() => console.log("[db] 历史明细已按 30 天窗口清理"))
    .catch((err) => console.error("[db] 历史明细清理失败（不影响启动）", err));

  if (g.__zhxbHooks) return;
  g.__zhxbHooks = true;

  // 退出前把内存库落盘，避免丢最后一批写入
  const close = async () => {
    try {
      const { flushNow } = await import("./lib/db");
      await flushNow();
      console.log("[db] 已落盘，安全退出");
    } catch (err) {
      console.error("[db] 退出落盘失败", err);
    }
  };

  // 通过 globalThis 访问，避免 Edge Runtime 静态分析把 process.once 当成不支持的 API
  const nodeProc = (globalThis as { process?: NodeJS.Process }).process;
  const onSignal = () => {
    void close().finally(() => nodeProc?.exit(0));
  };
  nodeProc?.once("SIGTERM", onSignal);
  nodeProc?.once("SIGINT", onSignal);
}
