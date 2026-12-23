/**
 * 佣金/点击对账报表（只读）。
 *
 * 用法：
 *   node --experimental-strip-types --env-file-if-exists=.env.local scripts/affiliate-report.mjs
 *   ... --days 7          统计最近 7 天的订单（默认 1 天）
 *
 * 输出四段：
 *   1. 三个平台的配置状态（只说开没开，不打印任何密钥）
 *   2. 本地点击账：已转链条数、点击数、点击 Top 帖
 *   3. 京东联盟订单（配置了才拉）：按 subUnionId → post_id 汇总预估/实际佣金
 *   4. 拼多多进宝订单（配置了才拉）：按 custom_parameters.sub → post_id 汇总
 *
 * 淘宝联盟订单需要 session 且接口按权限包不同，本脚本不猜接口，只提示去后台看 relation_id。
 */
import path from "node:path";

import Database from "better-sqlite3";

import {
  createFetchTransport,
  formatJdTimestamp,
  readJdUnionConfig,
  signParams,
} from "../src/lib/jd-union.ts";
import { readPddUnionConfig, signPddParams } from "../src/lib/pdd-union.ts";
import { readTbUnionConfig } from "../src/lib/tb-union.ts";

const argv = process.argv.slice(2);
const valueOf = (name, fallback) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};
const DAYS = Math.max(1, Number(valueOf("--days", "1")) || 1);
const DB_PATH = process.env.DB_PATH || path.join("data", "zhxb.db");

/** 账号标识不是密钥，但也没必要原样进日志/截图：只留后 4 位 */
const mask = (value) => {
  const text = String(value ?? "");
  return text.length <= 4 ? "****" : `****${text.slice(-4)}`;
};

/** 网关错误体可能回显请求参数：只保留白名单字段 */
const briefError = (payload) => {
  const error = payload?.error_response ?? {};
  return JSON.stringify({
    code: error.error_code ?? error.code ?? "",
    sub_code: error.sub_code ?? "",
    msg: error.error_msg ?? error.msg ?? error.sub_msg ?? "",
  });
};

/* 1. 配置状态 */
const jd = readJdUnionConfig();
const pdd = readPddUnionConfig();
const tb = readTbUnionConfig();
console.log("=== 1. 平台配置 ===");
console.log(
  `京东联盟: ${jd ? `已启用 pid=${mask(jd.pid)}` : "未启用（缺 JD_UNION_ENABLED=1 或必填项）"}`
);
console.log(
  `拼多多进宝: ${pdd ? `已启用 pid=${mask(pdd.pid)}` : "未启用（缺 PDD_UNION_ENABLED=1 或必填项）"}`
);
console.log(
  `淘宝联盟: ${tb ? `已启用 adzone=${mask(tb.adzoneId)} method=${tb.method}` : "未启用（TB_UNION_METHOD 必填，不猜默认值）"}`
);

/* 2. 本地点击账 */
const db = new Database(DB_PATH, { readonly: true });
const linkColumns = db
  .prepare("PRAGMA table_info(post_links)")
  .all()
  .map((c) => c.name);
const CONVERTED_FILTER = linkColumns.includes("provider")
  ? "provider <> ''"
  : "label LIKE '去%购买'";
const converted = db
  .prepare(`SELECT COUNT(*) AS c FROM post_links WHERE ${CONVERTED_FILTER}`)
  .get().c;
const totalLinks = db.prepare("SELECT COUNT(*) AS c FROM post_links").get().c;
const totalClicks = db.prepare("SELECT COALESCE(SUM(clicks),0) AS c FROM post_links").get().c;
console.log("\n=== 2. 本地点击账 ===");
console.log(`post_links 总数=${totalLinks}  已转链=${converted}  累计点击=${totalClicks}`);
if (converted > 0) {
  for (const row of db
    .prepare(
      `SELECT id, post_id, label, clicks, target_url FROM post_links
        WHERE ${CONVERTED_FILTER} ORDER BY clicks DESC LIMIT 10`
    )
    .all()) {
    console.log(
      `  link#${row.id} post#${row.post_id} clicks=${row.clicks} ${row.label} ${row.target_url.slice(0, 70)}`
    );
  }
} else {
  console.log("  （还没有任何已转链的按钮：先配凭据，再跑 affiliate-backfill）");
}
const clickTop = db
  .prepare(
    `SELECT post_id, SUM(clicks) AS c, COUNT(*) AS links FROM post_links
      GROUP BY post_id HAVING c > 0 ORDER BY c DESC LIMIT 5`
  )
  .all();
if (clickTop.length) {
  console.log("  点击最多的帖子：");
  for (const row of clickTop)
    console.log(`    post#${row.post_id} clicks=${row.c} link_rows=${row.links}`);
}

/* 3. 京东订单 */
/** 京东订单查询时间窗 `yyyyMMddHH`（UTC+8） */
function fmtHour(ms) {
  const d = new Date(ms + 8 * 3600_000);
  return d.toISOString().replace(/[-:T]/g, "").slice(0, 10);
}

function ymd(ms) {
  return new Date(ms + 8 * 3600_000).toISOString().slice(0, 10);
}

async function jdOrders() {
  if (!jd) {
    console.log("\n=== 3. 京东订单 ===\n未配置，跳过。");
    return;
  }
  const now = Date.now();
  const orderReq = {
    pageIndex: 1,
    pageSize: 100,
    type: 1,
    startTime: `${fmtHour(now - DAYS * 86_400_000)}`,
    endTime: `${fmtHour(now)}`,
  };
  const unsigned = {
    method: "jd.union.open.order.row.query",
    app_key: jd.appKey,
    // 与 jd-union.ts 一致：timestamp 必须是北京时间；v=2.0 实测 404 / code=15，必须 v=1.0
    timestamp: formatJdTimestamp(now),
    format: "json",
    v: "1.0",
    sign_method: "md5",
    "360buy_param_json": JSON.stringify({ orderReq }),
  };
  const body = new URLSearchParams({
    ...unsigned,
    sign: signParams(unsigned, jd.appSecret),
  }).toString();
  const transport = createFetchTransport();
  const res = await transport({
    url: jd.apiUrl,
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded;charset=utf-8" },
    body,
    signal: AbortSignal.timeout(jd.timeoutMs),
  });
  console.log("\n=== 3. 京东订单 ===");
  if (res.status !== 200) return console.log(`  查询失败 status=${res.status}`);
  let payload;
  try {
    payload = JSON.parse(res.text);
  } catch {
    return console.log("  响应不是 JSON，检查 JD_UNION_API_URL");
  }
  if (payload.error_response) return console.log(`  网关报错 ${briefError(payload)}`);
  const wrapper = payload.jd_union_open_order_row_query_response ?? {};
  let data = [];
  try {
    data = JSON.parse(wrapper.result ?? "{}").data ?? [];
  } catch {
    /* 结构变化时按空处理 */
  }
  const byPost = new Map();
  for (const row of data) {
    for (const sku of row.skuList ?? []) {
      const sub = String(sku.subUnionId || "");
      const key = sub.startsWith("post_") ? sub : "（无归因）";
      const acc = byPost.get(key) ?? { count: 0, estimate: 0, actual: 0 };
      acc.count++;
      acc.estimate += Number(sku.estimateCosPrice || 0);
      acc.actual += Number(sku.actualCosPrice || 0);
      byPost.set(key, acc);
    }
  }
  if (!byPost.size) return console.log("  近 " + DAYS + " 天没有订单（或接口未返回 skuList）");
  console.log(`  近 ${DAYS} 天订单明细按归因位汇总：`);
  for (const [key, acc] of [...byPost.entries()].sort((a, b) => b[1].estimate - a[1].estimate)) {
    console.log(
      `    ${key} 件数=${acc.count} 预估佣金=${acc.estimate.toFixed(2)} 实际佣金=${acc.actual.toFixed(2)}`
    );
  }
}

/* 4. 拼多多订单 */
async function pddOrders() {
  if (!pdd) {
    console.log("\n=== 4. 拼多多订单 ===\n未配置，跳过。");
    return;
  }
  const now = Date.now();
  console.log("\n=== 4. 拼多多订单 ===");
  const biz = {
    start_update_time: String(Math.floor((now - DAYS * 86_400_000) / 1000)),
    end_update_time: String(Math.floor(now / 1000)),
    page: "1",
    page_size: "100",
  };
  const params = {
    type: "pdd.ddk.order.list.increment.get",
    client_id: pdd.clientId,
    timestamp: String(Math.floor(now / 1000)),
    data_type: "JSON",
    version: "V1",
    ...biz,
  };
  const signed = { ...params, sign: signPddParams(params, pdd.clientSecret) };
  const transport = createFetchTransport();
  const res = await transport({
    url: pdd.apiUrl,
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded;charset=utf-8" },
    body: new URLSearchParams(signed).toString(),
    signal: AbortSignal.timeout(pdd.timeoutMs),
  });
  if (res.status !== 200) return console.log(`  查询失败 status=${res.status}`);
  let payload;
  try {
    payload = JSON.parse(res.text);
  } catch {
    return console.log("  响应不是 JSON，检查 PDD_UNION_API_URL");
  }
  if (payload.error_response) return console.log(`  网关报错 ${briefError(payload)}`);
  const list = payload.order_list ?? payload.order_list_get_response?.order_list ?? [];
  const byPost = new Map();
  for (const order of list) {
    let sub = "";
    let uid = "";
    try {
      const parsed = JSON.parse(order.custom_parameters || "{}");
      sub = String(parsed.sub || "");
      uid = String(parsed.uid || "");
    } catch {
      /* 非 JSON 直接忽略 */
    }
    // 新格式同时写 uid/sid/sub=post_<id>；保留 sub 优先，兼容只回显 uid 的订单形态。
    const key = sub.startsWith("post_") ? sub : uid.startsWith("post_") ? uid : "（无归因）";
    const acc = byPost.get(key) ?? { count: 0, amount: 0 };
    acc.count++;
    acc.amount += Number(order.promotion_amount || 0) / 100;
    byPost.set(key, acc);
  }
  if (!byPost.size) return console.log(`  近 ${DAYS} 天没有订单`);
  for (const [key, acc] of [...byPost.entries()].sort((a, b) => b[1].amount - a[1].amount)) {
    console.log(`    ${key} 单数=${acc.count} 佣金=${acc.amount.toFixed(2)} 元`);
  }
}

/* 5. 淘宝提示 */
console.log("\n=== 5. 淘宝联盟 ===");
console.log(
  tb
    ? `  已配置 method=${tb.method}，订单请到联盟后台按 relation_id（= post_<id>）筛选。本脚本不猜淘系订单接口。`
    : "  未配置，跳过。"
);

await jdOrders();
await pddOrders();

console.log(`\n生成时间：${ymd(Date.now())}（DB ${DB_PATH}）`);
db.close();
