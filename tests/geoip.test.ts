/**
 * GeoIP 省市维度回归：真实 xdb 查询、无效输入兜底、缓存失败可重建。
 * npm ci 后 ip2region 自带 xdb，测试不联网；closeGeo() 保证 isolate。
 */
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { lookupProvinceCity, getGeo, closeGeo, xdbPath, xdbPathV6 } from "../src/lib/geoip.ts";
import fs from "node:fs";

after(() => closeGeo());

test("默认双栈 xdb 路径都存在（Dockerfile/CI 断言两库都进镜像）", () => {
  assert.equal(fs.existsSync(xdbPath()), true, `v4 xdb 不存在：${xdbPath()}`);
  assert.equal(fs.existsSync(xdbPathV6()), true, `v6 xdb 不存在：${xdbPathV6()}`);
  assert.equal(xdbPath().endsWith("ip2region_v4.xdb"), true);
  assert.equal(xdbPathV6().endsWith("ip2region_v6.xdb"), true);
});

test("lookupProvinceCity：已知国内 IP 精确到省|市", async () => {
  closeGeo();
  assert.equal(await lookupProvinceCity("120.24.78.68"), "广东省|深圳市");
  assert.equal(await lookupProvinceCity("223.5.5.5"), "浙江省|杭州市");
  assert.equal(await lookupProvinceCity("1.2.4.8"), "北京市|北京市");
});

test("lookupProvinceCity：境外 IP 返回中文国家名（未映射回退英文）", async () => {
  // 内置中文映射命中：xdb 原文「United States|…|US」/「Australia|…|AU」
  assert.equal(await lookupProvinceCity("8.8.8.8"), "美国");
  assert.equal(await lookupProvinceCity("1.1.1.1"), "澳大利亚");
});

test("lookupProvinceCity：国内 IPv6 精确到省|市，境外 IPv6 返回国家名", async () => {
  // 双库路由：v6 国内地址与 v4 同一五段格式
  assert.equal(await lookupProvinceCity("2400:3200::1"), "浙江省|杭州市");
  assert.equal(await lookupProvinceCity("2001:4860:4860::8888"), "美国");
  assert.equal(await lookupProvinceCity("2606:4700:4700::1111"), "英国");
});

test("lookupProvinceCity：港澳台按省级、保留段与占位值返回空串", async () => {
  // 港澳台在 xdb 里是「中国|香港特别行政区|0|…|CN」，按省级展示（城市为 0 时只回省名）
  assert.equal(await lookupProvinceCity("113.252.0.1"), "香港特别行政区");
  assert.equal(await lookupProvinceCity("61.31.0.1"), "台湾省");
  // 文档保留段 2001:db8::1 → "Reserved|Reserved|Reserved|0|0"，不应展示
  assert.equal(await lookupProvinceCity("2001:db8::1"), "");
  assert.equal(await lookupProvinceCity("local"), "");
  assert.equal(await lookupProvinceCity("unknown"), "");
  assert.equal(await lookupProvinceCity(""), "");
  assert.equal(await lookupProvinceCity(undefined), "");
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

test("v6 库缺失时降级仅 v4：IPv4 仍精确、IPv6 返回空串", async () => {
  closeGeo();
  const original = process.env.GEOIP_XDB_V6_PATH;
  try {
    process.env.GEOIP_XDB_V6_PATH = "C:/__xianbaoju_no_such_file__/missing-v6.xdb";
    assert.equal(await lookupProvinceCity("223.5.5.5"), "浙江省|杭州市", "v4 查询不受影响");
    assert.equal(await lookupProvinceCity("2400:3200::1"), "", "仅 v4 库时 IPv6 回退空串");
  } finally {
    if (original === undefined) delete process.env.GEOIP_XDB_V6_PATH;
    else process.env.GEOIP_XDB_V6_PATH = original;
    closeGeo();
  }
});

test("v6 库损坏族不符时降级仅 v4（IPv4 不受牵连）", async () => {
  closeGeo();
  const original = process.env.GEOIP_XDB_V6_PATH;
  try {
    // 把 v4 库当 v6 加载 → family 校验失败，双库 open 抛错，应回退仅 v4
    process.env.GEOIP_XDB_V6_PATH = xdbPath();
    assert.equal(await lookupProvinceCity("223.5.5.5"), "浙江省|杭州市", "v4 应仍精确");
    assert.equal(await lookupProvinceCity("2400:3200::1"), "", "损坏 v6 时 IPv6 回退空串");
  } finally {
    if (original === undefined) delete process.env.GEOIP_XDB_V6_PATH;
    else process.env.GEOIP_XDB_V6_PATH = original;
    closeGeo();
  }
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
