/**
 * 精确省市地域查询（离线 ip2region IPv4 库，零网络请求）。
 *
 * 为什么单独成文件：ip2region 依赖 node:fs 读取 11MB xdb，只能跑在 Node.js runtime；
 * 把它隔离在这里，stat.ts / proxy.ts 的静态依赖链只多一层薄封装，便于 serverExternalPackages
 * 与构建期验证。任何失败都返回空串，由调用方保留原有的大区粗分值，统计永不拖垮主站。
 *
 * 隐私：只接收客户端 IP 做本地查表，**不写日志、不落库**；stat_events 里只存「省|市」文本，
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
      // 路径由环境变量或固定子目录决定；不让 Turbopack 追踪成「全项目动态文件访问」
      // （否则 standalone 会把整仓含 37MB v6 xdb 一起复制进产物；Dockerfile 另有 rm 兜底）。
      if (!fs.existsSync(/* turbopackIgnore: true */ file)) {
        warnOnce(`xdb 不存在：${file}（省市维度降级为大区）`);
        return null;
      }
      const instance = await IP2Region.open({ database: { path: file, format: "xdb" } });
      if (s.epoch !== epoch) {
        // closeGeo() 在 open 飞行中被调用（测试换库/优雅退出）：关掉迟到的句柄，不写回缓存。
        instance.close();
        return null;
      }
      s.instance = instance;
      s.warned = false; // 成功加载后复位，下一轮不同错误仍会告警一次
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
 * 查省市，返回「省|市」文本（如「广东省|深圳市」）；境外/未知/非法 IP 返回空串。
 * 只接受完整 IPv4 字面量：proxy 的 "local" / "unknown" 等占位值直接跳过，避免 INVALID_IP。
 * 必须 await getGeo()（首次约 45ms，之后是 resolved Promise 的微任务），调用方据此决定是否覆盖 region。
 */
export async function lookupProvinceCity(ip: string | undefined | null): Promise<string> {
  if (!ip || isIP(ip) !== 4) return "";
  const geo = await getGeo();
  if (!geo) return "";
  try {
    const result = geo.lookup(ip);
    const raw = result?.extensions?.region;
    if (typeof raw !== "string" || !raw) return "";
    const parts = raw.split("|");
    // 格式：国家|省|市|运营商|国家码；只要中国境内（第 5 段 CN 或首段「中国」）的省市。
    const isCn = parts[4] === "CN" || parts[0] === "中国";
    if (!isCn) return "";
    const province = (parts[1] ?? "").trim();
    const city = (parts[2] ?? "").trim();
    if (!province || province === "0") return "";
    if (!city || city === "0") return province;
    return `${province}|${city}`;
  } catch {
    // 单条 IP 查询失败（如极端分片）不影响整体，静默返回空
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
