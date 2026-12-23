/**
 * 京东联盟订单增量同步 CLI（按更新时间 type=3，默认从上次游标回看 5 分钟重叠，≤1 小时窗口分页拉取）。
 *
 * 放在 src/lib 而不是 scripts/：生产镜像 runner 只允许 COPY scripts/backup.mjs（构建上下文门禁），
 * 而 runner 已整目录复制 src/lib/（deploy 日报脚本同款做法）；因此容器内可直接执行：
 *   docker exec -i ciying-web node --experimental-strip-types src/lib/jd-orders-sync-cli.ts
 * 本地/开发机仍用 npm run orders:sync（scripts/jd-order-sync.mjs 只是转发入口）。
 *
 * 用法：
 *   npm run orders:sync                         # 增量同步到 data/affiliate-orders.json
 *   npm run orders:sync -- --dry-run --hours 2  # 只查询不写文件
 *   npm run orders:sync -- --days 7            # 首次补拉最近 7 天（每窗口 ≤1 小时）
 *   npm run orders:sync -- --from "2026-12-23 00:00:00" --to "2026-12-23 23:59:59"
 *   npm run orders:sync -- --type 1            # 按京东「下单时间」而不是更新时间查询
 *
 * 说明：
 * - 游标 cursorEnd（北京时间）与订单行存在快照 JSON，后台 /admin/orders 只读展示；
 * - 同一 orderId+skuId 幂等覆盖；任一窗口失败即停止并保留此前已成功窗口的游标；
 * - 不打印任何密钥、appKey、pid；不写主库、不改 schema。
 */
import { createFetchTransport, readJdUnionConfig } from "./jd-union.ts";
import {
  fetchJdOrderRows,
  formatJdOrderDateTime,
  JD_ORDER_LOOKBACK_DAYS_LIMIT,
  mergeJdOrders,
  parseJdOrderDateTime,
  summarizeJdOrdersSnapshot,
} from "./jd-orders.ts";
import {
  applyJdOrdersSync,
  defaultJdOrdersFilePath,
  readJdOrdersSnapshot,
  writeJdOrdersSnapshot,
} from "./jd-orders-store.ts";
import { JD_ORDER_SYNC_HELP_TEXT, parseJdOrderSyncArgs } from "./jd-orders-sync-args.ts";

function failArg(message: string): never {
  console.error(message);
  process.exit(2);
}

const parsedArgs = parseJdOrderSyncArgs(process.argv.slice(2));
if (!parsedArgs.ok) failArg(parsedArgs.error);
const {
  help,
  dryRun: DRY_RUN,
  file: FILE,
  queryType: QUERY_TYPE,
  hours: HOURS,
  days: DAYS,
  delayMs: DELAY_MS,
  fromText: FROM_TEXT,
  toText: TO_TEXT,
} = parsedArgs.options;

if (help) {
  console.log(JD_ORDER_SYNC_HELP_TEXT);
  process.exit(0);
}

const SNAPSHOT_PATH = FILE ? FILE : defaultJdOrdersFilePath();
const jd = readJdUnionConfig();
if (!jd) {
  console.error("京东联盟未配置（缺 JD_UNION_ENABLED=1 或必填项），零请求退出。");
  process.exit(1);
}

const nowMs = Date.now();
const OVERLAP_MS = 5 * 60_000;
const baseSnapshot = readJdOrdersSnapshot(SNAPSHOT_PATH);
let startMs: number;
let endMs = nowMs;
let modeNote = "";

if (FROM_TEXT || TO_TEXT) {
  const fromParsed = parseJdOrderDateTime(FROM_TEXT);
  if (fromParsed === null) failArg("--from 格式非法，需为 YYYY-MM-DD HH:mm:ss（北京时间）");
  startMs = fromParsed;
  if (TO_TEXT) {
    const toParsed = parseJdOrderDateTime(TO_TEXT);
    if (toParsed === null) failArg("--to 格式非法，需为 YYYY-MM-DD HH:mm:ss（北京时间）");
    endMs = toParsed;
  }
  modeNote = "显式时间范围";
} else if (HOURS !== null) {
  startMs = nowMs - HOURS * 3_600_000;
  modeNote = `最近 ${HOURS} 小时`;
} else if (DAYS !== null) {
  startMs = nowMs - DAYS * 86_400_000;
  modeNote = `最近 ${DAYS} 天`;
} else if (baseSnapshot.cursorEnd) {
  const cursorMs = parseJdOrderDateTime(baseSnapshot.cursorEnd);
  if (cursorMs === null) failArg(`快照游标 cursorEnd 非法：${baseSnapshot.cursorEnd}`);
  startMs = cursorMs - OVERLAP_MS;
  modeNote = `游标续拉（${baseSnapshot.cursorEnd} 回看 5 分钟重叠）`;
} else {
  startMs = nowMs - 24 * 3_600_000;
  modeNote = "无游标，默认拉取最近 24 小时";
}

if (endMs <= startMs) {
  console.log("开始时间不早于结束时间，没有需要同步的窗口。");
  process.exit(0);
}
const spanMs = endMs - startMs;
if (spanMs > JD_ORDER_LOOKBACK_DAYS_LIMIT * 86_400_000) {
  failArg(`查询范围超过京东 ${JD_ORDER_LOOKBACK_DAYS_LIMIT} 天上限，请缩小范围`);
}

const typeLabel = QUERY_TYPE === 1 ? "下单时间" : QUERY_TYPE === 2 ? "完成时间" : "更新时间";
console.log("=== 京东订单增量同步 ===");
console.log(`模式：${modeNote}；类型：${typeLabel}(type=${QUERY_TYPE})`);
console.log(
  `范围：${formatJdOrderDateTime(startMs)} ~ ${formatJdOrderDateTime(endMs)}（北京时间）`
);
console.log(`快照：${SNAPSHOT_PATH}${DRY_RUN ? "（dry-run 不写入）" : ""}`);

const transport = createFetchTransport();
let currentSnapshot = baseSnapshot;
let addedTotal = 0;
let updatedTotal = 0;
let rowsTotal = 0;
let failed = false;

try {
  const result = await fetchJdOrderRows({
    config: jd,
    transport,
    type: QUERY_TYPE,
    startMs,
    endMs,
    delayMs: DELAY_MS,
    onWindow: async ({ window, pages, rows }) => {
      rowsTotal += rows.length;
      if (DRY_RUN) {
        console.log(
          `  窗口 ${window.startTime} ~ ${window.endTime} 页=${pages} 行=${rows.length}（dry-run）`
        );
        return;
      }
      // 显式补拉历史范围时不回退已有游标，避免下次增量重复扫中间时段
      const nextCursor =
        currentSnapshot.cursorEnd && currentSnapshot.cursorEnd > window.endTime
          ? currentSnapshot.cursorEnd
          : window.endTime;
      const applied = applyJdOrdersSync(currentSnapshot, rows, {
        queryType: QUERY_TYPE,
        cursorEnd: nextCursor,
        updatedAt: new Date().toISOString(),
      });
      writeJdOrdersSnapshot(applied.snapshot, SNAPSHOT_PATH);
      currentSnapshot = applied.snapshot;
      addedTotal += applied.added;
      updatedTotal += applied.updated;
      console.log(
        `  窗口 ${window.startTime} ~ ${window.endTime} 页=${pages} 行=${rows.length} 新增=${applied.added} 更新=${applied.updated} 游标=${nextCursor}`
      );
    },
  });
  console.log(
    `完成：窗口=${result.windows} 页=${result.pages} 拉取行=${rowsTotal} 新增=${addedTotal} 更新=${updatedTotal}`
  );
  const finalRows =
    DRY_RUN && !baseSnapshot.rows.length
      ? result.rows
      : DRY_RUN
        ? mergeJdOrders(baseSnapshot.rows, result.rows).rows
        : currentSnapshot.rows;
  const summary = summarizeJdOrdersSnapshot(finalRows);
  console.log(
    `快照汇总：订单=${summary.orderCount} 订单行=${summary.lineCount} 件数=${summary.quantity} 预估佣金=${summary.totalEstimateFee.toFixed(2)} 实际佣金=${summary.totalActualFee.toFixed(2)}`
  );
  if (!DRY_RUN && currentSnapshot.cursorEnd) {
    console.log(
      `游标已推进至：${currentSnapshot.cursorEnd}（更新时间：${currentSnapshot.updatedAt}）`
    );
  }
  const sample = [...finalRows]
    .sort((a, b) => (a.orderTime < b.orderTime ? 1 : a.orderTime > b.orderTime ? -1 : 0))
    .slice(0, 5);
  if (sample.length) {
    console.log("最近 5 条：");
    for (const row of sample) {
      console.log(
        `  ${row.orderTime} 订单=${row.orderId} 状态=${row.statusLabel} 预估=${row.estimateFee.toFixed(2)} 实际=${row.actualFee.toFixed(2)} 归因=${row.subUnionId || row.postId ? row.subUnionId || `post_${row.postId}` : "（无归因）"} ${row.skuName}`
      );
    }
  }
} catch (err) {
  failed = true;
  console.error(`同步失败：${err instanceof Error ? err.message : String(err)}`);
  if (!DRY_RUN && currentSnapshot.cursorEnd) {
    console.error(`已成功窗口的进度已落盘，当前游标：${currentSnapshot.cursorEnd}`);
  }
}

process.exitCode = failed ? 1 : 0;
