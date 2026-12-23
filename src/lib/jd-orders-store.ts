/**
 * 京东联盟订单本地快照（只读展示给后台 /admin/orders，不写主库、不改 schema）。
 *
 * 位置默认与主库同目录（data/affiliate-orders.json），可用 AFFILIATE_ORDERS_FILE 覆盖。
 * 同步脚本负责原子写入（临时文件 + rename）；后台只读读取，文件缺失/损坏一律回退空快照，
 * 不让后台页面 500。
 */
import fs from "node:fs";
import path from "node:path";

import {
  mergeJdOrders,
  normalizeJdOrderRow,
  type JdOrderQueryType,
  type JdOrderRow,
} from "./jd-orders.ts";

export const JD_ORDERS_SNAPSHOT_VERSION = 1 as const;

export type JdOrdersSnapshot = {
  version: typeof JD_ORDERS_SNAPSHOT_VERSION;
  /** 最近一次同步写入时间（ISO UTC） */
  updatedAt: string;
  /** 最近一次成功同步窗口的结束时间（北京时间 yyyy-MM-dd HH:mm:ss）；增量游标 */
  cursorEnd: string;
  queryType: JdOrderQueryType;
  rows: JdOrderRow[];
};

export function emptyJdOrdersSnapshot(): JdOrdersSnapshot {
  return {
    version: JD_ORDERS_SNAPSHOT_VERSION,
    updatedAt: "",
    cursorEnd: "",
    queryType: 3,
    rows: [],
  };
}

/** 与 db.ts 的 DB_PATH 规则一致：优先 DB_PATH，否则 <cwd>/data/zhxb.db */
export function defaultJdOrdersFilePath(): string {
  const override = (process.env.AFFILIATE_ORDERS_FILE ?? "").trim();
  if (override) return path.resolve(override);
  const dbPath = process.env.DB_PATH
    ? path.resolve(process.env.DB_PATH)
    : path.join(process.cwd(), "data", "zhxb.db");
  return path.join(path.dirname(dbPath), "affiliate-orders.json");
}

function normalizeQueryType(value: unknown): JdOrderQueryType {
  const n = Number(value);
  return n === 1 || n === 2 ? n : 3;
}

/** 把任意读入/外部 JSON 归一成可信快照：非法行丢弃、同键去重、时间倒序 */
export function normalizeJdOrdersSnapshot(input: unknown): JdOrdersSnapshot {
  if (!input || typeof input !== "object" || Array.isArray(input)) return emptyJdOrdersSnapshot();
  const record = input as Record<string, unknown>;
  const rawRows = Array.isArray(record.rows) ? record.rows : [];
  const rows: JdOrderRow[] = [];
  for (const raw of rawRows) {
    const row = normalizeJdOrderRow(raw);
    if (row) rows.push(row);
  }
  const { rows: merged } = mergeJdOrders([], rows);
  return {
    version: JD_ORDERS_SNAPSHOT_VERSION,
    updatedAt: typeof record.updatedAt === "string" ? record.updatedAt : "",
    cursorEnd: typeof record.cursorEnd === "string" ? record.cursorEnd : "",
    queryType: normalizeQueryType(record.queryType),
    rows: merged,
  };
}

export function readJdOrdersSnapshot(
  filePath: string = defaultJdOrdersFilePath()
): JdOrdersSnapshot {
  try {
    // 快照路径可由 AFFILIATE_ORDERS_FILE/DB_PATH 覆盖，运行时动态读取，避免构建期追踪整个项目
    const text = fs.readFileSync(/*turbopackIgnore: true*/ filePath, "utf8");
    return normalizeJdOrdersSnapshot(JSON.parse(text));
  } catch {
    return emptyJdOrdersSnapshot();
  }
}

export function writeJdOrdersSnapshot(
  snapshot: JdOrdersSnapshot,
  filePath: string = defaultJdOrdersFilePath()
): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  try {
    fs.writeFileSync(/*turbopackIgnore: true*/ tmp, `${JSON.stringify(snapshot)}\n`, "utf8");
    fs.renameSync(/*turbopackIgnore: true*/ tmp, /*turbopackIgnore: true*/ filePath);
  } catch (err) {
    try {
      fs.rmSync(/*turbopackIgnore: true*/ tmp, { force: true });
    } catch {
      /* 清理临时文件失败不掩盖原始错误 */
    }
    throw err;
  }
}

export type ApplyJdOrdersSyncResult = {
  snapshot: JdOrdersSnapshot;
  added: number;
  updated: number;
};

/** 合并一窗口同步结果并推进游标；纯函数（不读写文件），便于测试 */
export function applyJdOrdersSync(
  base: JdOrdersSnapshot,
  incoming: JdOrderRow[],
  opts: {
    queryType: JdOrderQueryType;
    cursorEnd: string;
    updatedAt: string;
  }
): ApplyJdOrdersSyncResult {
  const { rows, added, updated } = mergeJdOrders(base.rows, incoming);
  return {
    snapshot: {
      version: JD_ORDERS_SNAPSHOT_VERSION,
      updatedAt: opts.updatedAt,
      cursorEnd: opts.cursorEnd,
      queryType: opts.queryType,
      rows,
    },
    added,
    updated,
  };
}
