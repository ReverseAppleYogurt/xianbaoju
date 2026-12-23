/**
 * 京东订单增量同步 CLI 的纯参数解析（无副作用、不读 env、不 exit，便于单测）。
 *
 * 返回 { ok: true, options } 或 { ok: false, error }；调用方负责打印并 exit 2。
 * 规则：--help 优先；数值参数必须是正数；--hours/--days 互斥且不能与 --from/--to 混用；
 * --to 必须搭配 --from；每个带值参数缺值时立即报错，不静默回退默认值。
 */

export type JdOrderSyncOptions = {
  help: boolean;
  dryRun: boolean;
  file: string;
  queryType: 1 | 2 | 3;
  hours: number | null;
  days: number | null;
  delayMs: number;
  fromText: string;
  toText: string;
};

export type JdOrderSyncArgsResult =
  { ok: true; options: JdOrderSyncOptions } | { ok: false; error: string };

class JdOrderSyncArgError extends Error {}

const KNOWN_FLAGS = new Set([
  "--help",
  "-h",
  "--dry-run",
  "--file",
  "--type",
  "--hours",
  "--days",
  "--from",
  "--to",
  "--delay-ms",
]);

const HELP_TEXT = [
  "用法：npm run orders:sync -- [选项]",
  "  -h, --help       显示本帮助",
  "  --hours N        从现在往前 N 小时（覆盖游标）",
  "  --days N         从现在往前 N 天（覆盖游标，最多 90 天）",
  "  --from 'YYYY-MM-DD HH:mm:ss'  显式开始时间（北京时间）",
  "  --to   'YYYY-MM-DD HH:mm:ss'  显式结束时间（北京时间，默认现在）",
  "  --type 1|2|3     1 下单时间 / 2 完成时间 / 3 更新时间（默认 3）",
  "  --dry-run        只查询并打印，不写快照文件",
  "  --file PATH      指定快照文件（默认 data/affiliate-orders.json）",
  "  --delay-ms N     请求间隔毫秒（默认 150）",
].join("\n");

export const JD_ORDER_SYNC_HELP_TEXT = HELP_TEXT;

export function parseJdOrderSyncArgs(argv: string[]): JdOrderSyncArgsResult {
  if (argv.includes("--help") || argv.includes("-h")) {
    return {
      ok: true,
      options: {
        help: true,
        dryRun: false,
        file: "",
        queryType: 3,
        hours: null,
        days: null,
        delayMs: 150,
        fromText: "",
        toText: "",
      },
    };
  }

  const valueOf = (flag: string, fallback: string): string => {
    const i = argv.indexOf(flag);
    if (i < 0) return fallback;
    const value = argv[i + 1];
    if (!value || value.startsWith("--")) throw new JdOrderSyncArgError(`${flag} 缺少取值`);
    return value;
  };
  const parsePositive = (flag: string): number | null => {
    const raw = valueOf(flag, "");
    if (!raw) return null;
    if (!/^\d+$/.test(raw) || Number(raw) <= 0) {
      throw new JdOrderSyncArgError(`${flag} 必须是正数`);
    }
    return Number(raw);
  };

  try {
    for (const token of argv) {
      if (token.startsWith("--") && !KNOWN_FLAGS.has(token)) {
        throw new JdOrderSyncArgError(`未知参数：${token}`);
      }
    }
    const typeRaw = valueOf("--type", "3");
    if (!["1", "2", "3"].includes(typeRaw)) {
      throw new JdOrderSyncArgError("--type 必须是 1 / 2 / 3");
    }
    const hours = parsePositive("--hours");
    const days = parsePositive("--days");
    const delayMs = parsePositive("--delay-ms") ?? 150;
    const fromText = valueOf("--from", "");
    const toText = valueOf("--to", "");
    if (hours !== null && days !== null) {
      throw new JdOrderSyncArgError("--hours 与 --days 不能同时使用");
    }
    if ((hours !== null || days !== null) && (fromText || toText)) {
      throw new JdOrderSyncArgError("--hours/--days 不能与 --from/--to 同时使用");
    }
    if (toText && !fromText) {
      throw new JdOrderSyncArgError("使用 --to 时必须同时提供 --from");
    }
    return {
      ok: true,
      options: {
        help: false,
        dryRun: argv.includes("--dry-run"),
        file: valueOf("--file", ""),
        queryType: Number(typeRaw) as 1 | 2 | 3,
        hours,
        days,
        delayMs,
        fromText,
        toText,
      },
    };
  } catch (err) {
    if (err instanceof JdOrderSyncArgError) return { ok: false, error: err.message };
    throw err;
  }
}
