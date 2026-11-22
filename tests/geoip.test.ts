/**
 * GeoIP 省市维度回归：真实 xdb 查询、无效输入兜底、缓存失败可重建。
 * npm ci 后 ip2region 自带 xdb，测试不联网；closeGeo() 保证 isolate。
 */
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { lookupProvinceCity, getGeo, closeGeo, xdbPath } from "../src/lib/geoip.ts";
import fs from "node:fs";

after(() => closeGeo());

test("默认 xdb 路径只指向 IPv4 库（v6 由 Dockerfile/CI 断言排除）", () => {
  assert.equal(fs.existsSync(xdbPath()), true, `xdb 不存在：${xdbPath()}`);
  assert.equal(xdbPath().endsWith("ip2region_v4.xdb"), true);
});

test("lookupProvinceCity：已知国内 IP 精确到省|市", async () => {
  closeGeo();
  assert.equal(await lookupProvinceCity("120.24.78.68"), "广东省|深圳市");
  assert.equal(await lookupProvinceCity("223.5.5.5"), "浙江省|杭州市");
  assert.equal(await lookupProvinceCity("1.2.4.8"), "北京市|北京市");
});

test("lookupProvinceCity：境外与本地占位值返回空串", async () => {
  assert.equal(await lookupProvinceCity("8.8.8.8"), "");
  // 港澳台在 xdb 里是「中国|香港特别行政区|0|…|CN」，按省级展示（城市为 0 时只回省名）
  assert.equal(await lookupProvinceCity("113.252.0.1"), "香港特别行政区");
  assert.equal(await lookupProvinceCity("61.31.0.1"), "台湾省");
  assert.equal(await lookupProvinceCity("local"), "");
  assert.equal(await lookupProvinceCity("unknown"), "");
  assert.equal(await lookupProvinceCity(""), "");
  assert.equal(await lookupProvinceCity(undefined), "");
  assert.equal(await lookupProvinceCity("2001:4860:4860::8888"), "");
});

test("getGeo 单例复用：并发调用返回同一实例", async () => {
  closeGeo();
  const [a, b] = await Promise.all([getGeo(), getGeo()]);
  assert.ok(a, "xdb 存在时应返回实例");
  assert.equal(a, b);
});

test("closeGeo 后有在飞 open：迟到的实例不回写缓存", async () => {
  closeGeo();
  const first = getGeo(); // 发起 open（11MB 读取，需数毫秒）
  closeGeo(); // open 尚未完成时关闭并递增 epoch
  const stale = await first;
  assert.equal(stale, null, "在飞 open 应在 epoch 变更后自行 close 并返回 null");
  const fresh = await getGeo();
  assert.ok(fresh, "新的 getGeo 应能重新打开，不受旧实例污染");
  const s = (globalThis as typeof globalThis & { __zhxbGeo?: { instance: unknown } }).__zhxbGeo;
  assert.equal(s?.instance, fresh);
});

test("在飞 open 返回 null 不误清新 promise（并发实例不泄漏）", async () => {
  closeGeo();
  const p1 = getGeo(); // epoch=E
  closeGeo(); // epoch=E+1，p1 将因 epoch 变更返回 null
  const p2 = getGeo(); // epoch=E+1，应成为新的 s.promise
  await p1;
  const s = (globalThis as typeof globalThis & { __zhxbGeo?: { promise: unknown } }).__zhxbGeo;
  assert.equal(s?.promise, p2, "旧 promise 的 null 结果不得清空新的 s.promise");
  await p2;
  closeGeo();
});

test("xdb 缺失时 getGeo 返回 null 且可重建（不永久降级）", async () => {
  closeGeo();
  const original = process.env.GEOIP_XDB_PATH;
  try {
    process.env.GEOIP_XDB_PATH = "C:/__xianbaoju_no_such_file__/missing.xdb";
    assert.equal(await lookupProvinceCity("120.24.78.68"), "");
    const s = (globalThis as typeof globalThis & { __zhxbGeo?: { promise: unknown } }).__zhxbGeo;
    assert.equal(s?.promise ?? null, null, "失败后必须清空 promise 让后续请求重试");
  } finally {
    if (original === undefined) delete process.env.GEOIP_XDB_PATH;
    else process.env.GEOIP_XDB_PATH = original;
    closeGeo();
  }
  assert.ok(await getGeo(), "恢复路径后应能重新加载");
});
