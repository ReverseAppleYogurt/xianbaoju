/**
 * 地域地图纯函数回归：经纬度投影、region 文本落点、人数聚合与 viewBox 边界。
 * 不依赖 React / 浏览器 API；坐标表变更时这里先红。
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { register } from "node:module";

register("./support/loader.mjs", import.meta.url);

const map = await import("../src/lib/geo-map-data.ts");

test("lonLatToPoint：经纬度钳制到可视范围，四角映射稳定", () => {
  assert.deepEqual(map.lonLatToPoint(-180, 84), { x: 0, y: 0 });
  assert.deepEqual(map.lonLatToPoint(180, -60), { x: map.MAP_W, y: map.MAP_H });
  assert.deepEqual(map.lonLatToPoint(0, 84), { x: 500, y: 0 });
  assert.deepEqual(map.lonLatToPoint(0, -60), { x: 500, y: map.MAP_H });
  assert.deepEqual(map.lonLatToPoint(999, 999), map.lonLatToPoint(180, 84));
});

test("resolveRegionPoint：国内精确到市、未知市回退省中心、境外按国家、旧大区带粗分标记", () => {
  const shenzhen = map.resolveRegionPoint("广东省|深圳市");
  assert.ok(shenzhen);
  assert.equal(shenzhen.key, "广东省|深圳");
  assert.equal(shenzhen.label, "广东·深圳");
  assert.equal(shenzhen.scope, "domestic");
  assert.deepEqual({ x: shenzhen.x, y: shenzhen.y }, map.lonLatToPoint(114.1, 22.5));

  const fallback = map.resolveRegionPoint("广东省|未知市");
  assert.ok(fallback);
  assert.equal(fallback.key, "广东省");
  assert.equal(fallback.label, "广东");
  assert.deepEqual({ x: fallback.x, y: fallback.y }, map.lonLatToPoint(113.4, 23.3));

  const usa = map.resolveRegionPoint("United States");
  assert.ok(usa);
  assert.equal(usa.key, "country:美国");
  assert.equal(usa.label, "美国");
  assert.equal(usa.scope, "overseas");

  const coarse = map.resolveRegionPoint("huabei");
  assert.ok(coarse);
  assert.equal(coarse.key, "coarse:huabei");
  assert.equal(coarse.label, "华北（旧粗分）");
  assert.equal(coarse.scope, "coarse");

  for (const label of ["local", "unknown", "火星", ""]) {
    assert.equal(map.resolveRegionPoint(label), null, label);
  }
});

test("aggregateRegionPoints：同点合并人数，本地/未知单列不伪装成地区", () => {
  const result = map.aggregateRegionPoints([
    { label: "广东省|深圳市", pv: 3 },
    { label: "广东省|深圳市", pv: 2 },
    { label: "广东省|未知市", pv: 1 },
    { label: "local", pv: 4 },
    { label: "unknown", pv: 1 },
    { label: "广东省|深圳市", pv: -9 },
  ]);
  assert.equal(result.totalPv, 11);
  assert.deepEqual(
    result.points.map((point) => ({ key: point.key, pv: point.pv })),
    [
      { key: "广东省|深圳", pv: 5 },
      { key: "广东省", pv: 1 },
    ]
  );
  assert.equal(result.unmappedPv, 5);
  assert.deepEqual(result.unmappedLabels, ["local 4", "unknown 1"]);
});

test("planClickBadges：click 大区点按自身落点出徽标，PV 省市点不吞掉标注", () => {
  // 生产口径：PV 有 GeoIP 时是「省|市」，click 只有大区 coarse:*，两套 key 不交集。
  const pv = map.aggregateRegionPoints([{ label: "广东省|深圳市", pv: 12 }]);
  const clicks = map.aggregateRegionPoints([{ label: "huadong", pv: 7 }]);
  const badges = map.planClickBadges(clicks.points, pv.points);
  assert.equal(badges.length, 1, "click 大区点必须独立产出徽标，不依赖是否命中 PV key");
  assert.equal(badges[0].key, "coarse:huadong");
  assert.equal(badges[0].clicks, 7);
  assert.ok(Number.isFinite(badges[0].x) && Number.isFinite(badges[0].y));
  assert.ok(badges[0].x >= 0 && badges[0].x <= map.MAP_W);
  assert.ok(badges[0].y >= 0 && badges[0].y <= map.MAP_H);

  // 旧粗分兜底场景：PV 与 click 同 key 时徽标贴着同一个锚点（偏移 13），只出一个。
  const pvCoarse = map.aggregateRegionPoints([{ label: "huadong", pv: 12 }]);
  const aligned = map.planClickBadges(clicks.points, pvCoarse.points);
  assert.equal(aligned.length, 1);
  assert.equal(aligned[0].key, "coarse:huadong");
  assert.equal(aligned[0].x, pvCoarse.points[0].x + 13);
  assert.equal(aligned[0].y, pvCoarse.points[0].y - 13);
});

test("组件接线：徽标层必须遍历 planClickBadges 结果，不能回退成按 PV 点过滤", () => {
  const src = fs.readFileSync(
    new URL("../src/components/admin-region-map.tsx", import.meta.url),
    "utf8"
  );
  assert.match(src, /planClickBadges\(clickAggregate\.points, aggregate\.points\)/);
  assert.match(src, /\{clickRows\s*\?\s*badges\.map\(/);
  assert.doesNotMatch(
    src,
    /aggregate\.points\s*\.filter\(\(point\) => clickByKey\.has\(point\.key\)\)/,
    "按 PV key 过滤 click 会让 GeoIP 下的标注恒为空"
  );
});

test("zoomViewBox / panViewBox：按钮与滚轮缩放始终锁在地图边界内", () => {
  const zoomed = map.zoomViewBox(map.MAP_VIEW, 2);
  assert.deepEqual(zoomed, { x: 250, y: 130, w: 500, h: 260 });

  assert.deepEqual(map.zoomViewBox(zoomed, 0.1), map.MAP_VIEW);
  assert.equal(map.zoomViewBox(map.MAP_VIEW, 100).w, map.MIN_VIEW_W);
  // 锚点必须留在原屏幕位置：10 * (250/1000) = 2.5，所以新 x/y 为 7.5，不是 0。
  assert.deepEqual(map.zoomViewBox(map.MAP_VIEW, 4, { x: 10, y: 10 }), {
    x: 7.5,
    y: 7.5,
    w: 250,
    h: 130,
  });
  assert.deepEqual(map.zoomViewBox(map.MAP_VIEW, 4, { x: -100, y: -100 }), {
    x: 0,
    y: 0,
    w: 250,
    h: 130,
  });

  assert.deepEqual(map.panViewBox(zoomed, 1000, 1000), { x: 500, y: 260, w: 500, h: 260 });
  assert.deepEqual(map.panViewBox(zoomed, -1000, -1000), { x: 0, y: 0, w: 500, h: 260 });
  assert.deepEqual(map.normalizeViewBox({ x: -50, y: 999, w: 2000, h: 100 }), map.MAP_VIEW);
});

test("精细示意轮廓：世界与省级 path 数量、起点和画布内有限坐标", () => {
  assert.ok(map.LAND_PATHS.length >= 32, "世界轮廓至少 32 段");
  assert.ok(map.PROVINCE_PATHS.length >= 34, "省级轮廓至少 34 段");

  for (const [name, paths] of [
    ["LAND_PATHS", map.LAND_PATHS],
    ["PROVINCE_PATHS", map.PROVINCE_PATHS],
  ] as const) {
    for (const d of paths) {
      assert.match(d, /^M/, `${name} 必须以 M 开头：${d}`);
      assert.ok(!/NaN|Infinity/i.test(d), `${name} 含非法数值：${d}`);
      const numbers = d.match(/-?\d+(?:\.\d+)?/g) ?? [];
      assert.equal(numbers.length % 2, 0, `${name} 坐标必须成对：${d}`);
      assert.ok(numbers.length >= 8, `${name} 每段至少 4 个顶点：${d}`);
      for (let i = 0; i < numbers.length; i += 2) {
        const x = Number(numbers[i]);
        const y = Number(numbers[i + 1]);
        assert.ok(Number.isFinite(x) && Number.isFinite(y), `${name} 坐标必须有限：${d}`);
        assert.ok(x >= -5 && x <= map.MAP_W + 5, `${name} x 越界：${d}`);
        assert.ok(y >= -5 && y <= map.MAP_H + 5, `${name} y 越界：${d}`);
      }
    }
  }
});
