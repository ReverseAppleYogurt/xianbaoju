/**
 * 后台地域地图的静态坐标与纯函数，零运行时依赖、零外部 GeoJSON、零 fetch。
 *
 * 为什么不引地图库：现有 region 只需把「省|市 / 国家」文本落到坐标点；
 * 轮廓使用内联的精细示意轮廓（非测绘边界、不作国界依据），只提供地理参照。
 * 等距圆柱投影 + 内联 path 常量在 SSR 阶段即可渲染，离线可用，符合 nonce CSP；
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
/** 转链点击徽标：锚点来自 click 自身的落点，绝不复用 PV 点的 key 命名空间。 */
export type ClickBadge = {
  key: string;
  label: string;
  scope: GeoScope;
  fullLabel: string;
  x: number;
  y: number;
  clicks: number;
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
 * 精细示意轮廓（非测绘边界）：七大洲 + 主要国家分界示意，仅给坐标点提供地理参照。
 * 全部为内联 TS 常量字符串，1000×520 viewBox 空间、等距圆柱投影后保留一位小数；
 * 零外部 GeoJSON / 零 fetch / 零依赖，SSR 与离线均可用。
 * 注意：这是示意性轮廓，不是测绘边界，也不作国界依据。
 */
export const LAND_PATHS: string[] = [
  "M33.3 68.6 L55.6 46.9 L111.1 50.6 L152.8 50.6 L194.4 57.8 L236.1 50.6 L277.8 39.7 L319.4 57.8 L333.3 86.7 L347.2 115.6 L319.4 133.6 L305.6 148.1 L291.7 176.9 L275 213.1 L269.4 223.9 L250 227.5 L230.6 209.4 L208.3 195 L194.4 191.4 L180.6 187.8 L166.7 180.6 L155.6 158.9 L155.6 130 L138.9 104.7 L111.1 86.7 L83.3 86.7 L55.6 93.9 Z", // 北美洲（27 顶点）
  "M275 274.4 L291.7 263.6 L311.1 263.6 L333.3 274.4 L355.6 285.3 L361.1 303.3 L377.8 310.6 L402.8 321.4 L402.8 339.4 L391.7 357.5 L383.3 382.8 L366.7 393.6 L352.8 426.1 L338.9 440.6 L327.8 447.8 L319.4 465.8 L311.1 491.1 L300 498.3 L291.7 476.7 L297.2 455 L302.8 429.7 L305.6 393.6 L291.7 357.5 L283.3 321.4 L275 296.1 Z", // 南美洲（25 顶点）
  "M472.2 173.3 L475 148.1 L486.1 130 L500 119.2 L522.2 108.3 L533.3 104.7 L555.6 104.7 L577.8 86.7 L583.3 68.6 L569.4 50.6 L541.7 50.6 L527.8 75.8 L513.9 93.9 L494.4 93.9 L486.1 122.8 Z", // 欧洲（15 顶点）
  "M452.8 252.8 L455.6 231.1 L472.2 209.4 L486.1 187.8 L500 173.3 L527.8 169.7 L555.6 187.8 L583.3 191.4 L591.7 202.2 L597.2 223.9 L611.1 249.2 L619.4 263.6 L641.7 260 L633.3 285.3 L616.7 310.6 L611.1 339.4 L597.2 368.3 L588.9 393.6 L577.8 418.9 L555.6 429.7 L541.7 404.4 L533.3 375.6 L525 321.4 L513.9 288.9 L486.1 285.3 L466.7 274.4 Z", // 非洲（26 顶点）
  "M569.4 50.6 L611.1 50.6 L666.7 43.3 L722.2 39.7 L777.8 32.5 L833.3 43.3 L888.9 43.3 L944.4 57.8 L972.2 79.4 L944.4 104.7 L902.8 122.8 L888.9 140.8 L875 158.9 L861.1 176.9 L847.2 195 L838.9 213.1 L833.3 231.1 L805.6 238.3 L791.7 267.2 L777.8 285.3 L763.9 267.2 L750 231.1 L722.2 274.4 L708.3 249.2 L694.4 223.9 L680.6 213.1 L666.7 213.1 L652.8 213.1 L638.9 195 L625 176.9 L611.1 158.9 L597.2 151.7 L583.3 140.8 L569.4 122.8 Z", // 亚洲（34 顶点）
  "M813.9 382.8 L819.4 411.7 L833.3 426.1 L855.6 418.9 L875 429.7 L888.9 440.6 L905.6 444.2 L916.7 429.7 L925 404.4 L905.6 375.6 L894.4 346.7 L875 346.7 L861.1 343.1 L847.2 353.9 L833.3 368.3 Z", // 大洋洲（15 顶点）
  "M0 512.8 L83.3 516.4 L166.7 512.8 L250 516.4 L333.3 512.8 L416.7 516.4 L500 512.8 L583.3 516.4 L666.7 512.8 L750 516.4 L833.3 512.8 L916.7 516.4 L1000 512.8 L1000 520 L0 520 Z", // 南极洲（投影底部裁切）（15 顶点）
  "M152.8 126.4 L175 126.4 L194.4 140.8 L211.1 155.3 L230.6 126.4 L250 133.6 L269.4 140.8 L291.7 140.8 L305.6 144.4 L313.9 130 L305.6 151.7 L291.7 173.3 L275 191.4 L277.8 213.1 L266.7 195 L250 198.6 L230.6 209.4 L213.9 198.6 L194.4 191.4 L180.6 184.2 L166.7 176.9 L155.6 151.7 Z", // 美国（22 顶点）
  "M111.1 86.7 L138.9 104.7 L152.8 122.8 L180.6 126.4 L208.3 126.4 L230.6 126.4 L250 133.6 L269.4 140.8 L291.7 140.8 L319.4 130 L333.3 111.9 L347.2 115.6 L333.3 86.7 L305.6 68.6 L277.8 50.6 L236.1 50.6 L194.4 57.8 L152.8 50.6 L111.1 57.8 Z", // 加拿大（19 顶点）
  "M175 187.8 L194.4 191.4 L208.3 195 L230.6 209.4 L250 227.5 L261.1 227.5 L255.6 238.3 L244.4 249.2 L233.3 245.6 L222.2 241.9 L208.3 231.1 L194.4 216.7 L180.6 202.2 Z", // 墨西哥（13 顶点）
  "M297.2 278.1 L319.4 288.9 L333.3 303.3 L355.6 288.9 L361.1 303.3 L377.8 310.6 L394.4 321.4 L402.8 332.2 L394.4 350.3 L388.9 375.6 L375 386.4 L366.7 393.6 L352.8 422.5 L341.7 411.7 L338.9 375.6 L325 346.7 L311.1 332.2 L305.6 310.6 L297.2 296.1 Z", // 巴西（19 顶点）
  "M300 498.3 L311.1 491.1 L319.4 465.8 L327.8 447.8 L338.9 440.6 L341.7 429.7 L338.9 411.7 L327.8 393.6 L322.2 382.8 L311.1 375.6 L305.6 393.6 L300 429.7 L300 465.8 Z", // 阿根廷（13 顶点）
  "M483.3 122.8 L491.7 119.2 L500 119.2 L502.8 111.9 L497.2 104.7 L491.7 93.9 L486.1 93.9 L483.3 104.7 L486.1 111.9 Z", // 英国（9 顶点）
  "M486.1 148.1 L497.2 148.1 L508.3 148.1 L519.4 144.4 L522.2 130 L516.7 122.8 L505.6 119.2 L494.4 122.8 L486.1 130 Z", // 法国（9 顶点）
  "M516.7 133.6 L527.8 133.6 L538.9 130 L541.7 119.2 L536.1 108.3 L525 104.7 L516.7 111.9 L516.7 122.8 Z", // 德国（8 顶点）
  "M475 148.1 L486.1 148.1 L497.2 158.9 L508.3 151.7 L508.3 169.7 L500 173.3 L486.1 173.3 L475 169.7 Z", // 西班牙（8 顶点）
  "M519.4 144.4 L527.8 144.4 L536.1 140.8 L544.4 151.7 L550 158.9 L544.4 166.1 L541.7 169.7 L533.3 151.7 L527.8 148.1 Z", // 意大利（9 顶点）
  "M555.6 86.7 L583.3 86.7 L611.1 104.7 L638.9 122.8 L666.7 122.8 L694.4 115.6 L722.2 122.8 L750 122.8 L777.8 122.8 L805.6 122.8 L833.3 111.9 L861.1 104.7 L888.9 104.7 L916.7 86.7 L944.4 86.7 L972.2 68.6 L944.4 50.6 L888.9 43.3 L833.3 43.3 L777.8 32.5 L722.2 39.7 L666.7 43.3 L611.1 50.6 L583.3 57.8 L555.6 68.6 Z", // 俄罗斯（25 顶点）
  "M688.9 216.7 L700 231.1 L702.8 249.2 L713.9 274.4 L722.2 267.2 L722.2 249.2 L736.1 231.1 L744.4 223.9 L755.6 223.9 L763.9 205.8 L755.6 195 L744.4 202.2 L727.8 195 L716.7 187.8 L705.6 180.6 L694.4 202.2 Z", // 印度（16 顶点）
  "M861.1 187.8 L869.4 180.6 L877.8 176.9 L886.1 173.3 L891.7 158.9 L897.2 151.7 L902.8 144.4 L894.4 140.8 L888.9 151.7 L883.3 166.1 L875 180.6 L866.7 184.2 Z", // 日本（12 顶点）
  "M763.9 285.3 L777.8 296.1 L791.7 310.6 L805.6 314.2 L819.4 317.8 L833.3 314.2 L847.2 310.6 L861.1 314.2 L875 317.8 L888.9 321.4 L875 332.2 L847.2 328.6 L819.4 332.2 L791.7 325 L772.2 310.6 Z", // 印度尼西亚（15 顶点）
  "M544.4 408.1 L555.6 429.7 L569.4 426.1 L583.3 415.3 L588.9 400.8 L586.1 386.4 L577.8 382.8 L569.4 397.2 L555.6 393.6 Z", // 南非（9 顶点）
  "M569.4 187.8 L583.3 191.4 L594.4 191.4 L597.2 213.1 L594.4 223.9 L588.9 223.9 L583.3 216.7 L569.4 209.4 Z", // 埃及（8 顶点）
  "M508.3 256.4 L522.2 256.4 L533.3 260 L538.9 267.2 L536.1 278.1 L527.8 285.3 L519.4 281.7 L511.1 274.4 Z", // 尼日利亚（8 顶点）
  "M572.2 158.9 L583.3 155.3 L597.2 151.7 L611.1 155.3 L622.2 162.5 L616.7 169.7 L605.6 173.3 L597.2 173.3 L583.3 169.7 L572.2 162.5 Z", // 土耳其（10 顶点）
  "M622.2 162.5 L633.3 166.1 L647.2 169.7 L658.3 173.3 L669.4 176.9 L675 198.6 L666.7 213.1 L655.6 209.4 L644.4 202.2 L633.3 195 L622.2 184.2 Z", // 伊朗（11 顶点）
  "M597.2 195 L611.1 195 L625 198.6 L638.9 205.8 L652.8 213.1 L644.4 231.1 L633.3 238.3 L619.4 241.9 L608.3 231.1 L597.2 216.7 Z", // 沙特阿拉伯（10 顶点）
  "M769.4 231.1 L777.8 231.1 L786.1 238.3 L791.7 249.2 L786.1 260 L777.8 274.4 L775 267.2 L772.2 249.2 Z", // 泰国（8 顶点）
  "M786.1 223.9 L794.4 223.9 L802.8 227.5 L800 238.3 L797.2 249.2 L794.4 263.6 L791.7 270.8 L788.9 267.2 L786.1 245.6 Z", // 越南（9 顶点）
  "M850 166.1 L858.3 166.1 L858.3 173.3 L855.6 176.9 L852.8 180.6 L850 173.3 L848.6 169.7 Z", // 韩国（7 顶点）
  "M833.3 238.3 L838.9 238.3 L844.4 245.6 L847.2 256.4 L841.7 267.2 L836.1 274.4 L833.3 260 L836.1 249.2 Z", // 菲律宾（8 顶点）
  "M980.6 429.7 L986.1 436.9 L991.7 444.2 L994.4 455 L983.3 462.2 L975 458.6 L972.2 447.8 L977.8 436.9 Z", // 新西兰（8 顶点）
];

/**
 * 省级精细示意轮廓（非测绘边界、不作国界依据）：34 个省级行政区 + 南海诸岛示意点。
 * 与 LAND_PATHS 同为 1000×520 等距圆柱投影内联 path，不依赖任何外部资源。
 * 只包含示意顶点，绝不可用于测绘、行政界址判定或国界依据。
 */
export const PROVINCE_PATHS: string[] = [
  "M820.6 158.2 L822.2 154.9 L824.2 155.6 L826.4 157.1 L826.1 159.6 L824.4 161.1 L822.2 160.7 L821.4 159.6 Z", // 北京市（8 顶点）
  "M824.2 161.1 L825 157.8 L827.2 158.2 L827.2 160.7 L826.1 163.9 L824.4 163.9 L825.6 164.3 L824.7 162.5 Z", // 天津市（8 顶点）
  "M815.3 153.5 L819.4 149.5 L823.6 153.5 L826.4 155.3 L831.9 155.3 L830.6 160.7 L827.8 166.1 L825 171.5 L820.8 173.3 L818.1 172.3 L816.1 167.9 L818.1 164.3 L815.3 160.7 L812.5 157.1 Z", // 河北省（14 顶点）
  "M806.1 156.4 L811.1 157.1 L816.7 158.9 L818.1 164.3 L815.3 169.7 L812.5 175.1 L808.9 178.4 L806.9 175.1 L807.8 169.7 L806.1 164.3 Z", // 山西省（10 顶点）
  "M770 148.8 L777.8 149.9 L786.1 152.4 L794.4 149.9 L802.8 149.9 L808.3 146.3 L816.7 142.6 L823.6 137.2 L831.9 135.4 L838.9 139 L845.8 135.4 L850.3 124.6 L847.2 121 L836.1 122.8 L830.6 126.4 L825 124.6 L819.4 131.8 L811.1 140.8 L805.6 148.1 L800 153.5 L794.4 160.7 L791.7 167.9 L786.1 168.3 L780.6 162.5 L775 157.1 Z", // 内蒙古自治区（25 顶点）
  "M830 149.9 L833.3 146.3 L838.9 146.3 L843.1 151.7 L849.4 153.5 L847.2 157.1 L843.9 159.6 L841.7 162.9 L838.1 163.2 L836.7 158.2 L831.9 155.3 Z", // 辽宁省（11 顶点）
  "M838.3 136.1 L844.4 137.2 L850 140.8 L855.6 144.4 L863.3 149.5 L864.7 146.3 L861.7 140.8 L859.7 143.7 L855.6 147.3 L851.4 148.8 L848.6 155.3 L844.4 155.6 L840.3 149.9 L836.9 146.6 Z", // 吉林省（14 顶点）
  "M836.7 110.9 L845.8 110.1 L854.2 111.9 L862.5 126.8 L873.6 128.6 L875.3 131.1 L868.3 140.1 L864.7 144.4 L861.7 146.3 L854.2 142.6 L850 137.9 L844.4 135.4 L840.3 140.1 L836.1 144.4 L837.5 135.4 L838.9 130 L836.7 124.6 Z", // 黑龙江省（17 顶点）
  "M835.7 188.1 L837.5 188.5 L839.4 189.9 L838.3 192.5 L837.8 191.4 L836.7 190.7 L836.1 192.8 Z", // 上海市（7 顶点）
  "M823.1 178.8 L826.4 175.9 L830.6 177.7 L834.7 178.8 L838.6 187.8 L837.5 191.4 L833.3 192.1 L830.6 189.6 L827.8 187.8 L823.6 186 Z", // 江苏省（10 顶点）
  "M827.8 192.1 L831.9 190.7 L836.1 192.1 L838.9 193.9 L841.7 195.7 L838.9 200.4 L837.5 204 L834.7 205.8 L831.9 202.2 L829.2 198.6 Z", // 浙江省（10 顶点）
  "M819.2 179.5 L823.6 178 L827.2 180.6 L831.9 186 L829.2 191.4 L827.8 195.7 L823.6 196.8 L820.8 193.2 L819.2 187.8 Z", // 安徽省（9 顶点）
  "M829.2 201.5 L833.3 201.1 L835.3 205.8 L833.3 210.2 L831.9 214.9 L829.2 218.1 L826.4 216.7 L823.6 213.1 L821.7 207.6 L823.6 204 L826.4 202.2 Z", // 福建省（11 顶点）
  "M815.3 196.8 L819.4 194.6 L823.6 196.8 L827.8 200.4 L829.2 205.8 L826.4 211.3 L823.6 214.9 L820.8 213.1 L818.1 209.4 L816.1 205.8 Z", // 江西省（10 顶点）
  "M818.9 173.3 L822.2 171.5 L826.4 173.3 L830.6 170.4 L834.7 167.9 L840.8 168.3 L840.3 173.3 L836.1 175.1 L833.3 177.7 L829.2 179.1 L823.6 178.8 L819.4 176.9 Z", // 山东省（12 顶点）
  "M806.4 172.6 L811.1 171.9 L815.3 172.6 L819.4 173.3 L823.9 175.1 L822.2 180.6 L820.8 186 L816.7 189.6 L812.5 187.8 L808.3 182.4 L806.9 176.9 Z", // 河南省（11 顶点）
  "M800.8 186 L805.6 183.1 L811.1 186 L816.7 187.8 L822.5 189.6 L820.8 195 L818.1 196.8 L813.9 198.6 L809.7 196.8 L805.6 193.2 L801.4 191.4 Z", // 湖北省（11 顶点）
  "M802.2 196.8 L806.9 194.6 L812.5 195.7 L817.5 198.6 L815.3 204 L813.9 209.4 L811.1 213.8 L808.3 211.3 L805.6 207.6 L802.8 204 Z", // 湖南省（10 顶点）
  "M804.7 214.9 L808.3 211.3 L812.5 213.1 L816.7 211.3 L820.8 214.9 L825.8 218.5 L824.2 221 L820.8 222.8 L818.1 222.1 L816.1 223.9 L813.9 223.5 L811.1 225.7 L806.9 226.8 L805 224.6 Z", // 广东省（14 顶点）
  "M790.3 211.3 L794.4 208 L800 208.7 L805.6 209.4 L811.1 213.1 L808.3 218.5 L805.6 223.9 L802.8 225.7 L800 224.6 L797.2 223.9 L794.4 223.9 L791.7 220.3 Z", // 广西壮族自治区（12 顶点）
  "M801.7 230.8 L803.3 230.4 L805.6 230.8 L808.1 231.8 L808.3 234 L806.9 236.9 L805 237.6 L803.3 236.5 L801.9 234 Z", // 海南省（9 顶点）
  "M792.2 187.1 L797.2 187.8 L801.4 189.6 L806.1 193.2 L805.6 198.6 L802.8 200.4 L798.6 201.5 L794.4 200.4 L792.2 195 Z", // 重庆市（9 顶点）
  "M770.8 186 L777.8 180.6 L784.7 179.5 L791.7 180.6 L798.6 186 L801.4 191.4 L798.6 196.8 L794.4 202.2 L791.7 207.6 L787.5 209.4 L783.3 204 L779.2 198.6 L773.6 193.2 Z", // 四川省（13 顶点）
  "M787.5 198.6 L791.7 197.9 L797.2 200.4 L802.8 202.2 L804.4 205.8 L801.4 209.4 L797.2 211.3 L793.1 213.1 L790.3 209.4 L787.5 204 Z", // 贵州省（10 顶点）
  "M770.8 202.2 L776.4 197.5 L781.9 198.6 L787.5 202.2 L794.4 204 L795 209.4 L791.7 216.7 L788.9 222.1 L784.7 222.1 L781.9 218.5 L777.8 225.7 L773.6 216.7 L770.8 209.4 Z", // 云南省（13 顶点）
  "M717.8 175.1 L725 171.5 L736.1 172.3 L747.2 173.3 L758.3 176.9 L769.4 180.6 L775.3 184.2 L773.6 191.4 L769.4 198.6 L763.9 200.4 L755.6 204 L747.2 204 L738.9 202.2 L730.6 196.8 L722.2 187.8 Z", // 西藏自治区（15 顶点）
  "M793.1 162.5 L797.2 161.1 L802.8 164.3 L806.9 167.9 L808.9 173.3 L805.6 178.8 L802.8 184.2 L800 188.9 L797.2 186 L795.8 180.6 L793.1 173.3 Z", // 陕西省（11 顶点）
  "M756.4 159.6 L763.9 149.9 L772.2 148.8 L779.2 151.7 L786.1 155.3 L791.7 158.9 L798.6 160.7 L801.9 166.1 L797.2 173.3 L791.7 175.1 L788.9 180.6 L784.7 178.8 L780.6 175.1 L775 171.5 L769.4 167.9 L763.9 164.3 Z", // 甘肃省（16 顶点）
  "M748.6 164.3 L755.6 161.4 L763.9 162.5 L772.2 164.3 L780.6 166.1 L786.4 171.5 L783.3 176.9 L779.2 180.6 L773.6 184.2 L766.7 186 L761.1 182.4 L754.2 178.8 L748.6 173.3 Z", // 青海省（13 顶点）
  "M788.9 162.5 L793.1 161.1 L797.2 164.3 L799.2 167.9 L797.2 172.6 L794.4 176.2 L791.7 175.1 L790.3 169.7 Z", // 宁夏回族自治区（8 顶点）
  "M704.2 162.5 L708.3 157.1 L716.7 153.5 L722.2 148.1 L729.2 140.8 L736.1 133.6 L743.1 125.7 L750 130 L758.3 135.4 L766.7 144.4 L767.8 151.7 L761.1 158.9 L752.8 160.7 L744.4 155.3 L736.1 153.5 L727.8 157.1 L719.4 160.7 L711.1 166.1 Z", // 新疆维吾尔自治区（18 顶点）
  "M833.6 212 L836.1 212.3 L838.3 214.9 L838.9 218.5 L837.5 222.1 L835.6 224.3 L833.9 222.1 L833.6 218.5 Z", // 台湾省（8 顶点）
  "M816.3 222.1 L816.7 221.7 L817.5 222.1 L818.3 222.8 L817.8 223.5 L816.9 223.3 L816.4 223.2 Z", // 香港特别行政区（7 顶点）
  "M815.3 223 L815.4 222.8 L815.6 223 L815.6 223.2 L815.5 223.3 L815.4 223.2 Z", // 澳门特别行政区（6 顶点）
  "M811.1 242.7 L811.9 241.9 L812.8 242.7 L811.9 244.1 Z", // 南海诸岛示意点·西沙（4 顶点）
  "M815.8 246.3 L816.7 245.6 L817.5 246.3 L816.7 247.7 Z", // 南海诸岛示意点·中沙（4 顶点）
  "M823.6 227.9 L824.2 227.1 L824.7 227.9 L824.2 228.9 Z", // 南海诸岛示意点·东沙（4 顶点）
  "M817.2 266.1 L818.6 265.4 L819.7 266.5 L818.6 268.3 L817.5 267.6 Z", // 南海诸岛示意点·南沙（5 顶点）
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

/**
 * 转链点击徽标落点：用 click 自己的聚合点定位，不遍历 PV 点。
 * 关键不变量：click 的 region 只有大区（key `coarse:*`），PV 在 GeoIP 可用时是省市
 * （key `省|市`）；两套 key 命名空间不交集。若按 PV 点 key 去找 click，生产上徽标恒为空，
 * 「地图增加转链标注」会静默失效。这里直接以 click 点自身坐标为锚，同 key 时贴 PV 圆点，
 * 不同粒度时落在大区锚点，保证任何配置下标注都能真实渲染。
 */
export function planClickBadges(
  clickPoints: RegionMapPoint[],
  pvPoints: RegionMapPoint[]
): ClickBadge[] {
  const pvByKey = new Map(pvPoints.map((point) => [point.key, point]));
  return clickPoints.map((click) => {
    const anchor = pvByKey.get(click.key) ?? click;
    return {
      key: click.key,
      label: click.label,
      scope: click.scope,
      fullLabel: click.fullLabel,
      x: Math.min(MAP_W - 10, anchor.x + 13),
      y: Math.max(10, anchor.y - 13),
      clicks: click.pv,
    };
  });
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
