import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { signParams, type Transport, type TransportRequest } from "../src/lib/jd-union.ts";
import {
  buildJdOrderQueryParams,
  fetchJdOrderRows,
  formatJdOrderDateTime,
  JD_ORDER_MAX_WINDOW_MS,
  JdOrderQueryError,
  jdOrderAttributionKey,
  jdOrderRowKey,
  jdOrderStatusLabel,
  mergeJdOrders,
  normalizeJdOrderRow,
  parseJdOrderDateTime,
  parseJdOrderQueryResponse,
  planJdOrderWindows,
  postIdFromSubUnionId,
  summarizeJdOrders,
  summarizeJdOrdersSnapshot,
  type JdOrderRow,
} from "../src/lib/jd-orders.ts";
import {
  applyJdOrdersSync,
  emptyJdOrdersSnapshot,
  normalizeJdOrdersSnapshot,
  readJdOrdersSnapshot,
  writeJdOrdersSnapshot,
} from "../src/lib/jd-orders-store.ts";
import { parseJdOrderSyncArgs } from "../src/lib/jd-orders-sync-args.ts";

const CONFIG = {
  appKey: "test-app-key",
  appSecret: "test-app-secret-NEVER-LOG",
  apiUrl: "https://api.jd.com/routerjson",
  timeoutMs: 1_000,
};

const RAW_ROW = {
  orderId: 3721419005169373,
  orderTime: "2026-12-23 13:52:48",
  finishTime: "",
  modifyTime: "2026-12-23 13:53:10",
  validCode: 16,
  subUnionId: "",
  siteId: 4111010774,
  positionId: 3111595052,
  skuId: 10239899177487,
  skuName: "箱居抽绳式垃圾袋家用加厚手提厨房宿舍用学生大号混色塑料袋提拉收口 抽绳垃圾袋2卷30只",
  skuNum: 1,
  price: 5.1,
  estimateCosPrice: 0.89,
  estimateFee: 0.02,
  actualCosPrice: 0,
  actualFee: 0,
  commissionRate: 2.1,
  finalRate: 90,
  orderEmt: 2,
  plus: 1,
};

function okResponse(data: unknown[], hasMore = false): string {
  return JSON.stringify({
    jd_union_open_order_row_query_responce: {
      code: "0",
      queryResult: JSON.stringify({
        code: 200,
        message: "success",
        requestId: "req-1",
        hasMore,
        data,
      }),
    },
  });
}

function transportFrom(
  handler: (body: Record<string, string>, req: TransportRequest) => { status: number; text: string }
): { transport: Transport; requests: TransportRequest[] } {
  const requests: TransportRequest[] = [];
  const transport: Transport = async (req) => {
    requests.push(req);
    const body = Object.fromEntries(new URLSearchParams(req.body).entries());
    return handler(body, req);
  };
  return { transport, requests };
}

test("京东订单时间格式与解析固定北京时间（UTC+8）", () => {
  const ms = Date.UTC(2026, 11, 23, 5, 52, 48);
  assert.equal(formatJdOrderDateTime(ms), "2026-12-23 13:52:48");
  assert.equal(parseJdOrderDateTime("2026-12-23 13:52:48"), ms);
  assert.equal(parseJdOrderDateTime("2026-12-23 13:52"), Date.UTC(2026, 11, 23, 5, 52, 0));
  assert.equal(parseJdOrderDateTime("2026-02-31 13:00:00"), null);
  assert.equal(parseJdOrderDateTime("2026122313"), null);
  assert.equal(parseJdOrderDateTime("2026-12-23 25:00:00"), null);
});

test("订单查询窗口按 ≤1 小时连续切分、无重叠无空隙", () => {
  const start = Date.UTC(2026, 11, 23, 5, 0, 0); // 13:00 北京
  const end = start + 2.5 * 3_600_000;
  const windows = planJdOrderWindows(start, end);
  assert.equal(windows.length, 3);
  assert.deepEqual(
    windows.map((w) => [w.startTime, w.endTime]),
    [
      ["2026-12-23 13:00:00", "2026-12-23 14:00:00"],
      ["2026-12-23 14:00:00", "2026-12-23 15:00:00"],
      ["2026-12-23 15:00:00", "2026-12-23 15:30:00"],
    ]
  );
  for (const w of windows) {
    assert.ok(w.endMs - w.startMs > 0 && w.endMs - w.startMs <= JD_ORDER_MAX_WINDOW_MS);
  }
  assert.equal(windows[0].endMs, windows[1].startMs);
  assert.throws(() => planJdOrderWindows(end, start), RangeError);
  assert.throws(() => planJdOrderWindows(start, end, JD_ORDER_MAX_WINDOW_MS + 1), RangeError);
});

test("订单查询参数：北京时间 timestamp、v=1.0、360buy_param_json 与 MD5 签名", () => {
  const params = buildJdOrderQueryParams({
    config: CONFIG,
    type: 1,
    startTime: "2026-12-23 13:00:00",
    endTime: "2026-12-23 14:00:00",
    pageIndex: 2,
    pageSize: 500,
    nowMs: Date.UTC(2026, 11, 23, 5, 52, 48),
  });
  assert.equal(params.method, "jd.union.open.order.row.query");
  assert.equal(params.v, "1.0");
  assert.equal(params.format, "json");
  assert.equal(params.sign_method, "md5");
  assert.equal(params.timestamp, "2026-12-23 13:52:48");
  assert.equal(params.app_key, CONFIG.appKey);
  const orderReq = JSON.parse(params["360buy_param_json"]).orderReq;
  assert.deepEqual(orderReq, {
    pageIndex: 2,
    pageSize: 100,
    type: 1,
    startTime: "2026-12-23 13:00:00",
    endTime: "2026-12-23 14:00:00",
  });
  const { sign, ...unsigned } = params;
  assert.equal(sign, signParams(unsigned, CONFIG.appSecret));
});

test("解析京东订单响应：responce + queryResult 字符串 + 扁平 data 数组", () => {
  const parsed = parseJdOrderQueryResponse(okResponse([RAW_ROW]));
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.code, "200");
  assert.equal(parsed.requestId, "req-1");
  assert.equal(parsed.hasMore, false);
  assert.equal(parsed.rows.length, 1);
  assert.equal(parsed.rows[0].orderId, 3721419005169373);
  const row = normalizeJdOrderRow(parsed.rows[0]);
  assert.ok(row);
  assert.equal(row!.orderId, "3721419005169373");
  assert.equal(row!.skuId, "10239899177487");
  assert.equal(row!.statusLabel, "已付款");
  assert.equal(row!.validCode, 16);
  assert.equal(row!.estimateFee, 0.02);
  assert.equal(row!.actualFee, 0);
  assert.equal(row!.estimateCosPrice, 0.89);
  assert.equal(row!.postId, 0);

  const stringFalse = parseJdOrderQueryResponse(
    JSON.stringify({
      jd_union_open_order_row_query_responce: {
        code: "0",
        queryResult: JSON.stringify({ code: 200, hasMore: "false", data: [RAW_ROW] }),
      },
    })
  );
  assert.equal(stringFalse.ok, true);
  if (stringFalse.ok) assert.equal(stringFalse.hasMore, false);
});

test("解析兼容 response / queryResult 对象 / data.orderRowResp / hasMore", () => {
  const payload = {
    jd_union_open_order_row_query_response: {
      code: "0",
      queryResult: {
        code: 200,
        hasMore: true,
        data: { orderRowResp: [{ ...RAW_ROW, subUnionId: "post_555474" }] },
      },
    },
  };
  const parsed = parseJdOrderQueryResponse(payload);
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.hasMore, true);
  assert.equal(parsed.rows.length, 1);
  const row = normalizeJdOrderRow(parsed.rows[0]);
  assert.equal(row!.postId, 555474);
  assert.equal(jdOrderAttributionKey(row!), "post_555474");
});

test("解析错误：453/400、error_response、非法 JSON、缺响应体都不抛异常", () => {
  const tooWide = parseJdOrderQueryResponse(
    JSON.stringify({
      jd_union_open_order_row_query_responce: {
        code: "0",
        queryResult: JSON.stringify({
          code: 453,
          message: "无效请求-查询时间范围超过1小时",
          requestId: "r",
        }),
      },
    })
  );
  assert.deepEqual(tooWide, {
    ok: false,
    code: "453",
    message: "无效请求-查询时间范围超过1小时",
  });

  const badParam = parseJdOrderQueryResponse({
    jd_union_open_order_row_query_responce: {
      code: "0",
      queryResult: JSON.stringify({ code: 400, message: "参数错误" }),
    },
  });
  assert.equal(badParam.ok, false);
  if (!badParam.ok) assert.equal(badParam.code, "400");

  const gatewayError = parseJdOrderQueryResponse({
    error_response: { code: "21", zh_desc: "app_key 无效", en_desc: "invalid app_key" },
  });
  assert.equal(gatewayError.ok, false);
  if (!gatewayError.ok) assert.equal(gatewayError.code, "21");

  const notJson = parseJdOrderQueryResponse("<html>bad gateway</html>");
  assert.equal(notJson.ok, false);
  if (!notJson.ok) assert.equal(notJson.code, "INVALID_JSON");

  const unknown = parseJdOrderQueryResponse({ foo: "bar" });
  assert.equal(unknown.ok, false);
  if (!unknown.ok) assert.equal(unknown.code, "UNKNOWN_RESPONSE");
});

test("状态码、subUnionId 归因提取与非法输入归一化", () => {
  assert.equal(jdOrderStatusLabel(16), "已付款");
  assert.equal(jdOrderStatusLabel(17), "已完成");
  assert.equal(jdOrderStatusLabel(15), "待付款");
  assert.equal(jdOrderStatusLabel(999), "未知(999)");
  assert.equal(postIdFromSubUnionId("post_555474"), 555474);
  assert.equal(postIdFromSubUnionId("post_555474x"), 0);
  assert.equal(postIdFromSubUnionId(""), 0);
  assert.equal(postIdFromSubUnionId("post_0"), 0);
  assert.equal(normalizeJdOrderRow({}), null);
  assert.equal(normalizeJdOrderRow(null), null);
  assert.equal(normalizeJdOrderRow([]), null);
  const badNumbers = normalizeJdOrderRow({
    orderId: 1,
    skuId: 2,
    price: "abc",
    estimateFee: null,
    skuNum: "x",
    validCode: "bad",
  });
  assert.ok(badNumbers);
  assert.equal(badNumbers!.price, 0);
  assert.equal(badNumbers!.estimateFee, 0);
  assert.equal(badNumbers!.skuNum, 0);
  assert.equal(badNumbers!.validCode, 0);
});

test("佣金汇总取 estimateFee/actualFee（不是 estimateCosPrice），按归因位分组", () => {
  const rowA = normalizeJdOrderRow(RAW_ROW)!;
  const rowB = normalizeJdOrderRow({
    ...RAW_ROW,
    orderId: 2,
    skuId: 3,
    subUnionId: "post_555474",
    estimateFee: 0.5,
    actualFee: 0.3,
    skuNum: 2,
  })!;
  assert.equal(jdOrderRowKey(rowA), "3721419005169373:10239899177487");
  const summary = summarizeJdOrders([rowA, rowB]);
  assert.equal(summary.length, 2);
  const attr = summary.find((s) => s.key === "post_555474")!;
  assert.equal(attr.lines, 1);
  assert.equal(attr.quantity, 2);
  assert.equal(attr.estimateFee, 0.5);
  assert.equal(attr.actualFee, 0.3);
  const none = summary.find((s) => s.key === "（无归因）")!;
  assert.equal(none.estimateFee, 0.02);
  assert.equal(none.actualFee, 0);

  const snapshotSummary = summarizeJdOrdersSnapshot([rowA, rowB, rowA]);
  assert.equal(snapshotSummary.orderCount, 2);
  assert.equal(snapshotSummary.lineCount, 3);
  assert.equal(snapshotSummary.quantity, 4);
  assert.equal(Number(snapshotSummary.totalEstimateFee.toFixed(2)), 0.54);
  assert.equal(Number(snapshotSummary.totalActualFee.toFixed(2)), 0.3);
});

test("幂等合并：同 orderId+skuId 覆盖计 updated、新键计 added，按时间倒序", () => {
  const rowA = normalizeJdOrderRow(RAW_ROW)!;
  const rowAUpdated = { ...rowA, estimateFee: 0.05, validCode: 17, statusLabel: "已完成" };
  const rowB = normalizeJdOrderRow({
    ...RAW_ROW,
    orderId: 9,
    skuId: 9,
    orderTime: "2026-12-24 10:00:00",
    estimateFee: 1,
  })!;
  const merged = mergeJdOrders([rowA], [rowAUpdated, rowB]);
  assert.equal(merged.added, 1);
  assert.equal(merged.updated, 1);
  assert.equal(merged.rows.length, 2);
  assert.equal(merged.rows[0].orderId, "9");
  assert.equal(merged.rows[1].estimateFee, 0.05);
  assert.equal(merged.rows[1].validCode, 17);
});

test("快照归一化/读写：缺失或损坏文件回退空、原子写入可回读、apply 推进游标", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xbj-jd-orders-"));
  const file = path.join(dir, "affiliate-orders.json");
  try {
    const empty = readJdOrdersSnapshot(file);
    assert.equal(empty.rows.length, 0);
    assert.equal(empty.cursorEnd, "");

    fs.writeFileSync(file, "{bad json", "utf8");
    assert.equal(readJdOrdersSnapshot(file).rows.length, 0);

    const row = normalizeJdOrderRow(RAW_ROW)!;
    const base = emptyJdOrdersSnapshot();
    const applied = applyJdOrdersSync(base, [row], {
      queryType: 3,
      cursorEnd: "2026-12-23 14:00:00",
      updatedAt: "2026-12-23T06:00:00.000Z",
    });
    assert.equal(applied.added, 1);
    assert.equal(applied.updated, 0);
    writeJdOrdersSnapshot(applied.snapshot, file);
    const readBack = readJdOrdersSnapshot(file);
    assert.equal(readBack.cursorEnd, "2026-12-23 14:00:00");
    assert.equal(readBack.updatedAt, "2026-12-23T06:00:00.000Z");
    assert.equal(readBack.queryType, 3);
    assert.equal(readBack.rows.length, 1);
    assert.equal(readBack.rows[0].estimateFee, 0.02);

    const normalized = normalizeJdOrdersSnapshot({
      cursorEnd: 123,
      rows: [{ ...RAW_ROW }, {}, "bad", { ...RAW_ROW, skuName: "dup" }],
    });
    assert.equal(normalized.rows.length, 1);
    assert.equal(normalized.cursorEnd, "");
    assert.equal(normalized.queryType, 3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("fetchJdOrderRows 按窗口分页、归一化，并拒绝超窗请求", async () => {
  const startMs = Date.UTC(2026, 11, 23, 5, 0, 0);
  const endMs = startMs + 2 * 3_600_000;
  let pageCalls = 0;
  const { transport, requests } = transportFrom((body) => {
    const req = JSON.parse(body["360buy_param_json"]).orderReq;
    assert.match(req.startTime, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    assert.match(req.endTime, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    assert.ok(
      Date.parse(req.endTime.replace(" ", "T") + "+08:00") -
        Date.parse(req.startTime.replace(" ", "T") + "+08:00") <=
        JD_ORDER_MAX_WINDOW_MS
    );
    pageCalls += 1;
    if (req.pageIndex === 1) {
      return {
        status: 200,
        text: okResponse([{ ...RAW_ROW, orderId: 100 + pageCalls, skuId: 1 }], true),
      };
    }
    return {
      status: 200,
      text: okResponse([{ ...RAW_ROW, orderId: 100 + pageCalls, skuId: 2 }], false),
    };
  });
  const seenWindows: string[] = [];
  const result = await fetchJdOrderRows({
    config: CONFIG,
    transport,
    type: 3,
    startMs,
    endMs,
    pageSize: 100,
    delayMs: 0,
    onWindow: ({ window, pages, rows }) => {
      assert.equal(pages, 2);
      assert.equal(rows.length, 2);
      seenWindows.push(`${window.startTime}~${window.endTime}`);
    },
  });
  assert.equal(result.windows, 2);
  assert.equal(result.pages, 4);
  assert.equal(result.rows.length, 4);
  assert.equal(requests.length, 4);
  assert.deepEqual(seenWindows, [
    "2026-12-23 13:00:00~2026-12-23 14:00:00",
    "2026-12-23 14:00:00~2026-12-23 15:00:00",
  ]);
  const body = Object.fromEntries(new URLSearchParams(requests[0].body).entries());
  assert.equal(body.method, "jd.union.open.order.row.query");
  assert.equal(body.v, "1.0");
  const { sign, ...unsigned } = body;
  assert.equal(sign, signParams(unsigned, CONFIG.appSecret));
});

test("fetchJdOrderRows 失败带 code/窗口；HTTP 非 200 同样报错", async () => {
  const startMs = Date.UTC(2026, 11, 23, 5, 0, 0);
  const endMs = startMs + 3_600_000;
  const errPayload = JSON.stringify({
    jd_union_open_order_row_query_responce: {
      code: "0",
      queryResult: JSON.stringify({ code: 453, message: "无效请求-查询时间范围超过1小时" }),
    },
  });
  const { transport } = transportFrom(() => ({ status: 200, text: errPayload }));
  await assert.rejects(
    () => fetchJdOrderRows({ config: CONFIG, transport, startMs, endMs }),
    (err: unknown) => {
      assert.ok(err instanceof JdOrderQueryError);
      assert.equal(err.code, "453");
      assert.match(err.message, /查询时间范围超过1小时/);
      assert.equal(err.window?.startTime, "2026-12-23 13:00:00");
      return true;
    }
  );

  const { transport: httpErr } = transportFrom(() => ({ status: 502, text: "bad gateway" }));
  await assert.rejects(
    () => fetchJdOrderRows({ config: CONFIG, transport: httpErr, startMs, endMs }),
    (err: unknown) => err instanceof JdOrderQueryError && err.code === "HTTP_502"
  );
});

test("CLI 参数解析：--hours/--days/--delay-ms 生效，互斥与缺值/非正数报错", () => {
  const okDefault = parseJdOrderSyncArgs(["--dry-run"]);
  assert.equal(okDefault.ok, true);
  if (okDefault.ok) {
    assert.equal(okDefault.options.dryRun, true);
    assert.equal(okDefault.options.queryType, 3);
    assert.equal(okDefault.options.delayMs, 150);
    assert.equal(okDefault.options.hours, null);
    assert.equal(okDefault.options.days, null);
  }
  const hours = parseJdOrderSyncArgs(["--hours", "2", "--delay-ms", "10"]);
  assert.equal(hours.ok, true);
  if (hours.ok) {
    assert.equal(hours.options.hours, 2);
    assert.equal(hours.options.delayMs, 10);
  }
  const days = parseJdOrderSyncArgs(["--days", "7"]);
  assert.equal(days.ok, true);
  if (days.ok) assert.equal(days.options.days, 7);
  for (const argv of [
    ["--hours", "2", "--days", "3"],
    ["--hours"],
    ["--hours", "0"],
    ["--days", "-1"],
    ["--delay-ms", "abc"],
    ["--type", "5"],
    ["--from", "2026-12-23 00:00:00", "--to"],
    ["--to", "2026-12-23 23:59:59"],
    ["--hours", "2", "--from", "2026-12-23 00:00:00"],
    ["--hurs", "2"],
    ["--hours=2"],
    ["--hours", "1e3"],
    ["--days", "0.5"],
    ["--delay-ms", "1.5"],
  ]) {
    const rejected = parseJdOrderSyncArgs(argv);
    assert.equal(rejected.ok, false, `应拒绝 ${argv.join(" ")}`);
  }
  const help = parseJdOrderSyncArgs(["--help"]);
  assert.equal(help.ok, true);
  if (help.ok) assert.equal(help.options.help, true);
});

test("脚本静态契约：报表与同步脚本使用新模块且不打印密钥", () => {
  const report = fs.readFileSync(path.join(process.cwd(), "scripts/affiliate-report.mjs"), "utf8");
  const syncEntry = fs.readFileSync(path.join(process.cwd(), "scripts/jd-order-sync.mjs"), "utf8");
  const sync = fs.readFileSync(path.join(process.cwd(), "src/lib/jd-orders-sync-cli.ts"), "utf8");
  assert.match(report, /fetchJdOrderRows/);
  assert.match(report, /summarizeJdOrders/);
  assert.doesNotMatch(report, /fmtHour/);
  assert.match(syncEntry, /jd-orders-sync-cli\.ts/);
  assert.match(sync, /jd_union_open_order_row_query_responce|fetchJdOrderRows/);
  assert.match(sync, /applyJdOrdersSync/);
  for (const text of [report, sync]) {
    assert.doesNotMatch(text, /console\.(log|error)\([^)]*appSecret/);
    assert.doesNotMatch(text, /console\.(log|error)\([^)]*clientSecret/);
  }
});

// 确保类型断言覆盖：JdOrderRow 可以被测试夹具直接构造
const typedRow: JdOrderRow = normalizeJdOrderRow(RAW_ROW)!;
assert.equal(typedRow.statusLabel, "已付款");
