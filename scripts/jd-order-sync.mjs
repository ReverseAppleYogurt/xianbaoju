/**
 * 京东联盟订单增量同步入口（npm run orders:sync / 本地运维）。
 * 实际实现放在 src/lib/jd-orders-sync-cli.ts：生产镜像 runner 只带 scripts/backup.mjs，
 * 但会整目录复制 src/lib/，因此容器内可直接执行 src/lib/jd-orders-sync-cli.ts。
 */
import "../src/lib/jd-orders-sync-cli.ts";
