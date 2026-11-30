/**
 * 后台地域地图的静态坐标与纯函数，零运行时依赖、零外部 GeoJSON。
 *
 * 为什么不引地图库：现有 region 只需把「省|市 / 国家」文本落到坐标点，
 * 不需要精确边界与路径计算。等距圆柱投影 + 小尺寸坐标表在 SSR 阶段即可渲染，
 * 交互层只改 viewBox，不触碰统计口径。完整 IP/UA 依旧不落库，这里只有粗分文本。
 */
import { REGION_LABELS, type RegionClass } from "./stat-dimensions";

export const MAP_W = 1000;
export const MAP_H = 520;
const LAT_TOP = 84;
const LAT_BOTTOM = -60;
export const MIN_VIEW_W = 160;
export const MAP_VIEW: ViewBox = { x: 0, y: 0, w: MAP_W, h: MAP_H };

export type ViewBox = { x: number; y: number; w: number; h: number };
export type GeoScope = "domestic" | "overseas" | "coarse";
export type RegionMapPoint = {
  key: string;
  label: string;
  fullLabel: string;
  scope: GeoScope;
  lon: number;
  lat: number;
  x: number;
  y: number;
  pv: number;
};
export type RegionAggregate = {
  points: RegionMapPoint[];
  unmappedPv: number;
  unmappedLabels: string[];
  totalPv: number;
};

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const round1 = (value: number) => Math.round(value * 10) / 10;

/** 等距圆柱投影：经纬度钳制到可视范围，避免脏坐标把 viewBox 撑爆。 */
export function lonLatToPoint(lon: number, lat: number): { x: number; y: number } {
  const safeLon = clamp(Number.isFinite(lon) ? lon : 0, -180, 180);
  const safeLat = clamp(Number.isFinite(lat) ? lat : 0, LAT_BOTTOM, LAT_TOP);
  return {
    x: round1(((safeLon + 180) / 360) * MAP_W),
    y: round1(((LAT_TOP - safeLat) / (LAT_TOP - LAT_BOTTOM)) * MAP_H),
  };
}

type Place = { name: string; lon: number; lat: number };

/** 省级中心点；精确城市缺失时回退到省中心，保证「省|市」文本不会丢到地图外。 */
const PROVINCES: Place[] = [
  { name: "北京市", lon: 116.4, lat: 39.9 },
  { name: "天津市", lon: 117.2, lat: 39.1 },
  { name: "河北省", lon: 114.5, lat: 38.0 },
  { name: "山西省", lon: 112.5, lat: 37.8 },
  { name: "内蒙古自治区", lon: 111.7, lat: 43.0 },
  { name: "辽宁省", lon: 123.4, lat: 41.8 },
  { name: "吉林省", lon: 125.3, lat: 43.7 },
  { name: "黑龙江省", lon: 127.6, lat: 47.9 },
  { name: "上海市", lon: 121.5, lat: 31.2 },
  { name: "江苏省", lon: 118.8, lat: 32.0 },
  { name: "浙江省", lon: 120.2, lat: 30.3 },
  { name: "安徽省", lon: 117.2, lat: 31.8 },
  { name: "福建省", lon: 118.0, lat: 26.0 },
  { name: "江西省", lon: 115.7, lat: 27.6 },
  { name: "山东省", lon: 118.0, lat: 36.4 },
  { name: "河南省", lon: 113.6, lat: 34.7 },
  { name: "湖北省", lon: 112.3, lat: 30.9 },
  { name: "湖南省", lon: 111.7, lat: 27.6 },
  { name: "广东省", lon: 113.4, lat: 23.3 },
  { name: "广西壮族自治区", lon: 108.3, lat: 22.8 },
  { name: "海南省", lon: 109.8, lat: 19.2 },
  { name: "重庆市", lon: 106.5, lat: 29.6 },
  { name: "四川省", lon: 102.7, lat: 30.6 },
  { name: "贵州省", lon: 106.7, lat: 26.8 },
  { name: "云南省", lon: 101.5, lat: 25.0 },
  { name: "西藏自治区", lon: 91.1, lat: 30.6 },
  { name: "陕西省", lon: 108.9, lat: 34.3 },
  { name: "甘肃省", lon: 103.8, lat: 36.1 },
  { name: "青海省", lon: 96.0, lat: 35.7 },
  { name: "宁夏回族自治区", lon: 106.2, lat: 37.3 },
  { name: "新疆维吾尔自治区", lon: 87.6, lat: 43.8 },
  { name: "台湾省", lon: 121.0, lat: 23.7 },
  { name: "香港特别行政区", lon: 114.2, lat: 22.3 },
  { name: "澳门特别行政区", lon: 113.5, lat: 22.2 },
];

const PROVINCE_BY_NAME = new Map(PROVINCES.map((item) => [item.name, item]));
const PROVINCE_ALIASES: Record<string, string> = {
  内蒙古: "内蒙古自治区",
  广西: "广西壮族自治区",
  西藏: "西藏自治区",
  宁夏: "宁夏回族自治区",
  新疆: "新疆维吾尔自治区",
  香港: "香港特别行政区",
  澳门: "澳门特别行政区",
};

function stripRegionSuffix(value: string): string {
  return value.replace(/(省|市|自治区|特别行政区|地区|自治州|盟)$/, "");
}

function canonicalProvince(raw: string): Place | null {
  const value = raw.trim();
  if (!value) return null;
  const direct = PROVINCE_BY_NAME.get(value);
  if (direct) return direct;
  const alias = PROVINCE_ALIASES[value];
  if (alias) return PROVINCE_BY_NAME.get(alias) ?? null;
  for (const item of PROVINCES) {
    if (stripRegionSuffix(item.name) === value) return item;
  }
  return null;
}

/** 高频城市坐标。键为「省全名|不带后缀的市名」，与 geoip 的「省|市」文本对齐。 */
const CITIES: Record<string, { lon: number; lat: number }> = {
  "北京市|北京": { lon: 116.4, lat: 39.9 },
  "天津市|天津": { lon: 117.2, lat: 39.1 },
  "上海市|上海": { lon: 121.5, lat: 31.2 },
  "重庆市|重庆": { lon: 106.5, lat: 29.6 },
  "河北省|石家庄": { lon: 114.5, lat: 38.0 },
  "河北省|唐山": { lon: 118.2, lat: 39.6 },
  "山西省|太原": { lon: 112.5, lat: 37.8 },
  "内蒙古自治区|呼和浩特": { lon: 111.7, lat: 40.8 },
  "内蒙古自治区|包头": { lon: 109.8, lat: 40.7 },
  "辽宁省|沈阳": { lon: 123.4, lat: 41.8 },
  "辽宁省|大连": { lon: 121.6, lat: 38.9 },
  "吉林省|长春": { lon: 125.3, lat: 43.9 },
  "黑龙江省|哈尔滨": { lon: 126.6, lat: 45.8 },
  "江苏省|南京": { lon: 118.8, lat: 32.1 },
  "江苏省|苏州": { lon: 120.6, lat: 31.3 },
  "江苏省|无锡": { lon: 120.3, lat: 31.5 },
  "江苏省|徐州": { lon: 117.2, lat: 34.3 },
  "江苏省|南通": { lon: 120.9, lat: 32.0 },
  "浙江省|杭州": { lon: 120.2, lat: 30.3 },
  "浙江省|宁波": { lon: 121.6, lat: 29.9 },
  "浙江省|温州": { lon: 120.7, lat: 28.0 },
  "浙江省|嘉兴": { lon: 120.8, lat: 30.7 },
  "浙江省|金华": { lon: 119.6, lat: 29.1 },
  "安徽省|合肥": { lon: 117.2, lat: 31.8 },
  "安徽省|芜湖": { lon: 118.4, lat: 31.3 },
  "福建省|福州": { lon: 119.3, lat: 26.1 },
  "福建省|厦门": { lon: 118.1, lat: 24.5 },
  "福建省|泉州": { lon: 118.6, lat: 24.9 },
  "江西省|南昌": { lon: 115.9, lat: 28.7 },
  "江西省|赣州": { lon: 114.9, lat: 25.8 },
  "山东省|济南": { lon: 117.0, lat: 36.7 },
  "山东省|青岛": { lon: 120.4, lat: 36.1 },
  "山东省|烟台": { lon: 121.4, lat: 37.5 },
  "山东省|潍坊": { lon: 119.1, lat: 36.7 },
  "河南省|郑州": { lon: 113.6, lat: 34.7 },
  "河南省|洛阳": { lon: 112.5, lat: 34.6 },
  "河南省|南阳": { lon: 112.5, lat: 32.9 },
  "湖北省|武汉": { lon: 114.3, lat: 30.6 },
  "湖北省|宜昌": { lon: 111.3, lat: 30.7 },
  "湖南省|长沙": { lon: 112.9, lat: 28.2 },
  "湖南省|衡阳": { lon: 112.6, lat: 26.9 },
  "广东省|广州": { lon: 113.3, lat: 23.1 },
  "广东省|深圳": { lon: 114.1, lat: 22.5 },
  "广东省|珠海": { lon: 113.6, lat: 22.3 },
  "广东省|佛山": { lon: 113.1, lat: 23.0 },
  "广东省|东莞": { lon: 113.8, lat: 23.0 },
  "广东省|中山": { lon: 113.4, lat: 22.5 },
  "广东省|惠州": { lon: 114.4, lat: 23.1 },
  "广东省|汕头": { lon: 116.7, lat: 23.4 },
  "广东省|湛江": { lon: 110.4, lat: 21.2 },
  "广西壮族自治区|南宁": { lon: 108.3, lat: 22.8 },
  "广西壮族自治区|桂林": { lon: 110.3, lat: 25.3 },
  "海南省|海口": { lon: 110.3, lat: 20.0 },
  "海南省|三亚": { lon: 109.5, lat: 18.3 },
  "四川省|成都": { lon: 104.1, lat: 30.7 },
  "四川省|绵阳": { lon: 104.7, lat: 31.5 },
  "贵州省|贵阳": { lon: 106.6, lat: 26.6 },
  "云南省|昆明": { lon: 102.8, lat: 25.0 },
  "云南省|大理": { lon: 100.3, lat: 25.6 },
  "西藏自治区|拉萨": { lon: 91.1, lat: 29.7 },
  "陕西省|西安": { lon: 108.9, lat: 34.3 },
  "陕西省|宝鸡": { lon: 107.2, lat: 34.4 },
  "甘肃省|兰州": { lon: 103.8, lat: 36.1 },
  "青海省|西宁": { lon: 101.8, lat: 36.6 },
  "宁夏回族自治区|银川": { lon: 106.2, lat: 38.5 },
  "新疆维吾尔自治区|乌鲁木齐": { lon: 87.6, lat: 43.8 },
  "新疆维吾尔自治区|喀什": { lon: 75.9, lat: 39.5 },
  "台湾省|台北": { lon: 121.5, lat: 25.0 },
  "台湾省|高雄": { lon: 120.3, lat: 22.6 },
  "香港特别行政区|香港": { lon: 114.2, lat: 22.3 },
  "澳门特别行政区|澳门": { lon: 113.5, lat: 22.2 },
};

/** 与 geoip.ts 的 COUNTRY_ZH 同口径；额外接受英文原值，未命中仍回退文字明细。 */
const COUNTRY_POINTS: Record<string, { lon: number; lat: number }> = {
  美国: { lon: -98, lat: 39 },
  英国: { lon: -2, lat: 54 },
  加拿大: { lon: -106, lat: 56 },
  德国: { lon: 10, lat: 51 },
  法国: { lon: 2, lat: 46 },
  日本: { lon: 138, lat: 37 },
  韩国: { lon: 128, lat: 36 },
  新加坡: { lon: 104, lat: 1 },
  澳大利亚: { lon: 134, lat: -25 },
  新西兰: { lon: 172, lat: -41 },
  印度: { lon: 79, lat: 22 },
  俄罗斯: { lon: 95, lat: 61 },
  巴西: { lon: -52, lat: -10 },
  荷兰: { lon: 5, lat: 52 },
  爱尔兰: { lon: -8, lat: 53 },
  瑞士: { lon: 8, lat: 47 },
  瑞典: { lon: 15, lat: 62 },
  印度尼西亚: { lon: 118, lat: -2 },
  越南: { lon: 106, lat: 16 },
  泰国: { lon: 101, lat: 15 },
  菲律宾: { lon: 122, lat: 12 },
  马来西亚: { lon: 102, lat: 4 },
  西班牙: { lon: -4, lat: 40 },
  意大利: { lon: 13, lat: 42 },
  土耳其: { lon: 35, lat: 39 },
  乌克兰: { lon: 31, lat: 49 },
  波兰: { lon: 19, lat: 52 },
  墨西哥: { lon: -102, lat: 23 },
};

const COUNTRY_ALIASES: Record<string, string> = {
  "United States": "美国",
  USA: "美国",
  "United Kingdom": "英国",
  Canada: "加拿大",
  Germany: "德国",
  France: "法国",
  Japan: "日本",
  "South Korea": "韩国",
  Korea: "韩国",
  Singapore: "新加坡",
  Australia: "澳大利亚",
  "New Zealand": "新西兰",
  India: "印度",
  Russia: "俄罗斯",
  Brazil: "巴西",
  Netherlands: "荷兰",
  Ireland: "爱尔兰",
  Switzerland: "瑞士",
  Sweden: "瑞典",
  Indonesia: "印度尼西亚",
  Vietnam: "越南",
  Thailand: "泰国",
  Philippines: "菲律宾",
  Malaysia: "马来西亚",
  Spain: "西班牙",
  Italy: "意大利",
  Turkey: "土耳其",
  Ukraine: "乌克兰",
  Poland: "波兰",
  Mexico: "墨西哥",
};

/** 老数据的大区兜底值：只给粗分中心点，展示层标注「旧粗分」避免假装精确。 */
const COARSE_POINTS: Partial<Record<RegionClass, { lon: number; lat: number }>> = {
  huabei: { lon: 114, lat: 39 },
  huadong: { lon: 118, lat: 31 },
  huanan: { lon: 113, lat: 23 },
  huazhong: { lon: 112, lat: 29 },
  xinan: { lon: 102, lat: 29 },
  xibei: { lon: 101, lat: 38 },
  dongbei: { lon: 125, lat: 45 },
  hkmo: { lon: 114, lat: 22 },
  overseas: { lon: 20, lat: 25 },
};

/**
 * 极简陆地轮廓（不是测绘边界）：只用于给坐标点提供地理参照，避免引入 GeoJSON 依赖。
 * 坐标为 1000×520 viewBox 空间；粗精度与本面板的粗粒度统计口径一致。
 */
export const LAND_PATHS: string[] = [
  "M40 88 L105 58 L205 54 L278 82 L298 122 L262 152 L224 156 L202 205 L158 222 L118 188 L76 166 Z",
  "M282 28 L356 20 L402 52 L372 92 L316 84 Z",
  "M236 228 L302 214 L336 264 L310 340 L278 408 L246 356 L222 286 Z",
  "M466 104 L520 84 L568 96 L582 132 L548 160 L494 162 L466 134 Z",
  "M476 170 L572 158 L604 218 L580 306 L532 366 L492 304 L458 224 Z",
  "M570 66 L688 48 L838 56 L944 108 L906 172 L820 202 L762 252 L680 232 L622 184 L572 132 Z",
  "M818 330 L900 318 L948 358 L914 414 L850 404 L816 362 Z",
  "M720 276 L768 268 L790 302 L752 318 Z",
];

/** 把「省|市」压成「省·市」短标签，与文字明细保持一致。 */
export function shortRegionLabel(raw: string, scope?: GeoScope): string {
  const value = raw.trim();
  if (scope === "coarse" && value in REGION_LABELS) {
    return `${REGION_LABELS[value as RegionClass]}（旧粗分）`;
  }
  if (!value.includes("|")) return value;
  return value
    .split("|")
    .slice(0, 2)
    .map((part) => stripRegionSuffix(part.trim()))
    .join("·");
}

/** region 文本 → 地图点。无法定位（本地/内网/未知/陌生国家）返回 null，交给文字明细兜底。 */
export function resolveRegionPoint(raw: string): RegionMapPoint | null {
  const value = raw.trim();
  if (!value) return null;

  if (value in REGION_LABELS) {
    const coarse = COARSE_POINTS[value as RegionClass];
    if (!coarse) return null;
    const { x, y } = lonLatToPoint(coarse.lon, coarse.lat);
    return {
      key: `coarse:${value}`,
      label: shortRegionLabel(value, "coarse"),
      fullLabel: value,
      scope: "coarse",
      lon: coarse.lon,
      lat: coarse.lat,
      x,
      y,
      pv: 0,
    };
  }

  const parts = value
    .split("|")
    .map((part) => part.trim())
    .filter(Boolean);
  const province = canonicalProvince(parts[0] ?? "");
  if (province) {
    const cityRaw = stripRegionSuffix(parts[1] ?? "");
    const city = cityRaw ? CITIES[`${province.name}|${cityRaw}`] : null;
    const place = city ?? province;
    const key = city ? `${province.name}|${cityRaw}` : province.name;
    const { x, y } = lonLatToPoint(place.lon, place.lat);
    return {
      key,
      label: city ? shortRegionLabel(value) : stripRegionSuffix(province.name),
      fullLabel: value,
      scope: "domestic",
      lon: place.lon,
      lat: place.lat,
      x,
      y,
      pv: 0,
    };
  }

  const countryKey = COUNTRY_ALIASES[value] ?? value;
  const country = COUNTRY_POINTS[countryKey];
  if (!country) return null;
  const { x, y } = lonLatToPoint(country.lon, country.lat);
  return {
    key: `country:${countryKey}`,
    label: countryKey,
    fullLabel: value,
    scope: "overseas",
    lon: country.lon,
    lat: country.lat,
    x,
    y,
    pv: 0,
  };
}

/** 今日地域文本 → 地图聚合点；未定位人数单列，绝不伪装成某个地区。 */
export function aggregateRegionPoints(rows: Array<{ label: string; pv: number }>): RegionAggregate {
  const byKey = new Map<string, RegionMapPoint>();
  const unmapped = new Map<string, number>();
  let totalPv = 0;
  let unmappedPv = 0;

  for (const row of rows) {
    const pv = Number.isFinite(row.pv) && row.pv > 0 ? Math.floor(row.pv) : 0;
    if (!pv) continue;
    totalPv += pv;
    const point = resolveRegionPoint(row.label);
    if (!point) {
      const label = row.label.trim() || "未知";
      unmappedPv += pv;
      unmapped.set(label, (unmapped.get(label) ?? 0) + pv);
      continue;
    }
    const existing = byKey.get(point.key);
    if (existing) existing.pv += pv;
    else byKey.set(point.key, { ...point, pv });
  }

  return {
    points: [...byKey.values()].sort((a, b) => b.pv - a.pv || a.label.localeCompare(b.label)),
    unmappedPv,
    unmappedLabels: [...unmapped.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([label, count]) => `${label} ${count}`),
    totalPv,
  };
}

/** 规整 viewBox：固定宽高比、最小缩放与边界钳制，防止滚轮/拖拽把地图拖飞。 */
export function normalizeViewBox(view: ViewBox): ViewBox {
  const rawW = Number.isFinite(view.w) ? view.w : MAP_W;
  const w = clamp(rawW, MIN_VIEW_W, MAP_W);
  const h = w * (MAP_H / MAP_W);
  return {
    x: clamp(Number.isFinite(view.x) ? view.x : 0, 0, MAP_W - w),
    y: clamp(Number.isFinite(view.y) ? view.y : 0, 0, MAP_H - h),
    w,
    h,
  };
}

/** factor>1 放大、<1 缩小；anchor 缺省为当前视口中心，缩放后保持锚点不动。 */
export function zoomViewBox(
  view: ViewBox,
  factor: number,
  anchor?: { x: number; y: number }
): ViewBox {
  const current = normalizeViewBox(view);
  const safeFactor = Number.isFinite(factor) && factor > 0 ? factor : 1;
  const w = clamp(current.w / safeFactor, MIN_VIEW_W, MAP_W);
  const h = w * (MAP_H / MAP_W);
  const at = anchor ?? { x: current.x + current.w / 2, y: current.y + current.h / 2 };
  return normalizeViewBox({
    x: at.x - ((at.x - current.x) * w) / current.w,
    y: at.y - ((at.y - current.y) * h) / current.h,
    w,
    h,
  });
}

/** 拖拽平移：dx/dy 是 viewBox 坐标增量，边界外钳制。 */
export function panViewBox(view: ViewBox, dx: number, dy: number): ViewBox {
  const current = normalizeViewBox(view);
  return normalizeViewBox({
    x: current.x + (Number.isFinite(dx) ? dx : 0),
    y: current.y + (Number.isFinite(dy) ? dy : 0),
    w: current.w,
    h: current.h,
  });
}
