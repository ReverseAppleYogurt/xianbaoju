/**
 * 精确地域查询（离线 ip2region v4+v6 双库，零网络请求）。
 *
 * 为什么单独成文件：ip2region 依赖 node:fs 读取 xdb，只能跑在 Node.js runtime；
 * 把它隔离在这里，stat.ts / proxy.ts 的静态依赖链只多一层薄封装，便于 serverExternalPackages
 * 与构建期验证。任何失败都返回空串，由调用方保留原有的大区粗分值，统计永不拖垮主站。
 *
 * 返回口径：国内地址返回「省|市」，境外地址返回中文国家名（无内置映射时回退英文国名），
 * 保留/保留段（Reserved/0）与非法地址返回空串。
 *
 * 隐私：只接收客户端 IP 做本地查表，**不写日志、不落库**；stat_events 里只存地域文本，
 * 不存完整 IP（完整 IP 仍只用于 visitor_key/ipLabel 的哈希与脱敏标签）。
 */
import path from "node:path";
import fs from "node:fs";
import { isIP } from "node:net";
import { IP2Region } from "ip2region/node";

type GeoInstance = InstanceType<typeof IP2Region>;

const GLOBAL = globalThis as typeof globalThis & {
  __zhxbGeo?: {
    promise: Promise<GeoInstance | null> | null;
    instance: GeoInstance | null;
    warned: boolean;
    /** 与 instance 配对的版本号：closeGeo() 递增后，在飞的 open 完成时不写回旧实例。 */
    epoch: number;
  };
};

function state() {
  if (!GLOBAL.__zhxbGeo) {
    GLOBAL.__zhxbGeo = { promise: null, instance: null, warned: false, epoch: 0 };
  }
  return GLOBAL.__zhxbGeo;
}

/** 允许用环境变量覆盖 xdb 路径；默认与 npm 安装位置一致，Docker runner 会显式 COPY 到这里。 */
export function xdbPath(): string {
  return (
    process.env.GEOIP_XDB_PATH ||
    path.join(process.cwd(), "node_modules/ip2region/data/ip2region_v4.xdb")
  );
}

/** IPv6 库路径，与 v4 同目录；缺失时 getGeo 降级为仅 v4（IPv6 地址归空、回退大区）。 */
export function xdbPathV6(): string {
  return (
    process.env.GEOIP_XDB_V6_PATH ||
    path.join(process.cwd(), "node_modules/ip2region/data/ip2region_v6.xdb")
  );
}

/**
 * 常见国家/地区英文名 → 中文。xdb 的 region 首段境外是英文（如「United States」），
 * 只映射高频来源，未命中回落英文原文（不猜、不编造）。
 */
const COUNTRY_ZH: Record<string, string> = {
  "United States": "美国",
  "United Kingdom": "英国",
  Canada: "加拿大",
  Germany: "德国",
  France: "法国",
  Japan: "日本",
  "South Korea": "韩国",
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

function warnOnce(message: string): void {
  const s = state();
  if (s.warned) return;
  s.warned = true;
  console.warn(`[geoip] ${message}`);
}

/**
 * 懒加载单例。Promise 缓存在 globalThis 上避免并发重复读 11MB 文件；
 * 失败时清空缓存允许后续请求重试（避免一次 ENOENT 让进程永久降级）。
 */
export function getGeo(): Promise<GeoInstance | null> {
  const s = state();
  if (s.instance) return Promise.resolve(s.instance);
  if (s.promise) return s.promise;

  const epoch = s.epoch;
  const p = (async () => {
    try {
      const file = xdbPath();
      const fileV6 = xdbPathV6();
      // 路径由环境变量或固定子目录决定；不让 Turbopack 追踪成「全项目动态文件访问」。
      if (!fs.existsSync(/* turbopackIgnore: true */ file)) {
        warnOnce(`xdb 不存在：${file}（地域维度降级为大区）`);
        return null;
      }
      // 双库打开：v6 缺失或损坏都不能拖累 v4。先尝试双库，失败则退回仅 v4
      // （ip2region 的 databases 分支任一库校验失败会整体抛错，必须显式兜底）。
      let instance: GeoInstance;
      let v6Degraded = false;
      const hasV6 = fs.existsSync(/* turbopackIgnore: true */ fileV6);
      if (hasV6) {
        try {
          instance = await IP2Region.open({
            databases: {
              4: { path: file, format: "xdb" },
              6: { path: fileV6, format: "xdb" },
            },
          });
        } catch {
          v6Degraded = true;
          // 不在这里 warnOnce：若回退的 v4 open 也失败，外层 catch 的告警必须能打出来。
          instance = await IP2Region.open({ database: { path: file, format: "xdb" } });
        }
      } else {
        instance = await IP2Region.open({ database: { path: file, format: "xdb" } });
      }
      if (s.epoch !== epoch) {
        // closeGeo() 在 open 飞行中被调用（测试换库/优雅退出）：关掉迟到的句柄，不写回缓存。
        instance.close();
        return null;
      }
      s.instance = instance;
      s.warned = false; // 成功加载后复位，下一轮不同错误仍会告警一次
      if (v6Degraded) warnOnce("v6 库损坏或格式不符，已降级仅 v4（IPv6 地址回退大区）");
      return instance;
    } catch (err) {
      // 只打错误码/名称，不打印 err 对象（IP2RegionError 的 details 带文件路径与 cause）。
      warnOnce(`初始化失败：${err instanceof Error ? err.name : "Error"}（省市维度降级为大区）`);
      return null;
    }
  })();

  s.promise = p;
  // 失败后清缓存让后续请求重试：必须用 then 而非 async 里的 finally——
  // xdb 缺失时 async 体全程同步返回，finally 会早于这里的 s.promise = p 执行而被覆盖。
  // 必须校验 s.promise === p：若期间 closeGeo + 新 getGeo 已把 s.promise 换成更新的请求，
  // 旧的 null 结果不能误清新 promise（否则并发 open 会重复读 11MB 且泄漏实例）。
  void p.then((instance) => {
    if (!instance && s.promise === p) s.promise = null;
  });
  return p;
}

/**
 * 查地域文本：国内返回「省|市」（如「广东省|深圳市」「浙江省|杭州市」，
 * 港澳台按省级如「香港特别行政区」「台湾省」）；境外返回中文国家名（未映射回退英文）；
 * 保留段/未知/非法地址返回空串。
 * 接受完整 IPv4 或 IPv6 字面量：proxy 的 "local" / "unknown" 等占位值直接跳过，避免 INVALID_IP。
 * 必须 await getGeo()（首次双库约 60-95ms，之后是 resolved Promise 的微任务），调用方据此决定是否覆盖 region。
 */
export async function lookupProvinceCity(ip: string | undefined | null): Promise<string> {
  if (!ip) return "";
  const family = isIP(ip);
  if (family !== 4 && family !== 6) return "";
  const geo = await getGeo();
  if (!geo) return "";
  try {
    const result = geo.lookup(ip);
    const raw = result?.extensions?.region;
    if (typeof raw !== "string" || !raw) return "";
    const parts = raw.split("|");
    // 格式：国家|省|市|运营商|国家码。
    const country = (parts[0] ?? "").trim();
    const code = (parts[4] ?? "").trim();
    // 保留/保留地址（2001:db8::1 → "Reserved|Reserved|Reserved|0|0"）不展示，回退大区。
    if (!country || country === "0" || country === "Reserved") return "";
    const isCn = code === "CN" || country === "中国" || country === "China";
    if (isCn) {
      const province = (parts[1] ?? "").trim();
      const city = (parts[2] ?? "").trim();
      if (!province || province === "0") return "";
      if (!city || city === "0") return province;
      return `${province}|${city}`;
    }
    // 境外：中文映射优先；小于 24 字符（与 region 列 clip(32) 留余量），未命中回退英文原文。
    const zh = COUNTRY_ZH[country];
    const label = zh || country;
    return label.length <= 24 ? label : label.slice(0, 24);
  } catch {
    // 单条 IP 查询失败（如 v6 库缺失导致 UNSUPPORTED_FAMILY、极端分片）回退大区，不影响整体
    return "";
  }
}

/** 测试与 closeStore() 用：释放句柄并清空缓存，便于重建与隔离。 */
export function closeGeo(): void {
  const s = state();
  try {
    s.instance?.close();
  } catch {
    /* 重复 close 安全，异常忽略 */
  }
  s.instance = null;
  s.promise = null;
  s.warned = false;
  s.epoch += 1;
}
