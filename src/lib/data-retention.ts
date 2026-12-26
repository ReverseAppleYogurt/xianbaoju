/**
 * 数据保留期的**唯一来源**（隐私政策、清理脚本口径都以此为准）。
 *
 * 为什么要有这个文件：2026-11-24 实测发现三处说法互相矛盾——
 * 隐私页写「访问日志 30 天 / 推送日志 90 天」、`scripts/prune.mjs` 默认 30 天且头注释称
 * `stat_events` 永久保留、而 `deploy/stats-cron.sh` 实际按 180 天清理 `stat_events`。
 * 合规陈述与实现不一致属于实质风险，靠「记得同步」治不住，所以把数值抽出来：
 * 页面渲染它、测试断言它，改一处漏一处会直接测挂。
 *
 * 注意：清理脚本是 `.mjs` 且在生产宿主机 cron 里跑（镜像内无 src/ 源码），
 * 因此这里的数值必须与脚本默认值手工保持一致；`tests/retention.test.ts` 会读脚本源码做交叉断言，
 * 任何一侧改动而另一侧没跟上都会 FAIL（这是刻意的）。
 */
export const RETENTION = {
  /** stat_events 明细（含完整来源 IP，仅后台可见；HMAC 访客键，UA 仅粗分类） */
  statEventDays: 180,
  /** link_clicks / source_runs / push_logs / login_codes（scripts/prune.mjs 默认值） */
  detailDays: 30,
  /** 未确认的邮件订阅（email-subscribers.purgeUnconfirmed） */
  emailPendingDays: 30,
  /** nginx 访问日志：与 deploy/logrotate-xianbaoju 的 `rotate 14` 对齐（代码侧只能声明） */
  accessLogDays: 14,
  /** 站内备份保留（同机 + 每日一次；scripts/backup.mjs 按份数轮转，保留最近 7 份 ≈ 7 天，不扩大磁盘占用） */
  backupDays: 7,
  /** 用户导出/删除操作审计（只含脱敏摘要与计数，不含邮箱原文/IP/UA） */
  userOpLogDays: 180,
} as const;

export type RetentionKey = keyof typeof RETENTION;
