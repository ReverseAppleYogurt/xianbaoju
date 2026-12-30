/**
 * 访问闸门手动开关（后台 /admin/geo-gate 单一真值源）。
 *
 * 文件落在挂载数据卷 data/geo-gate.json（容器内 /app/data/geo-gate.json，
 * 宿主机 /srv/xianbaoju/data/geo-gate.json），由宿主机 root 同步器
 * xianbaoju-geo-gate-sync.sh 每 5 秒读一次并生成 nginx/fail2ban 配置。
 * 容器不直接碰 nginx 或 sudo，权限边界保持最小。
 *
 * 失败方向恒为「继续屏蔽」：文件缺失、损坏或超限都按 enforce + 空名单处理。
 */
import { isIP } from "node:net";
import fs from "node:fs/promises";
import path from "node:path";

export type GeoGateMode = "enforce" | "bypass";

export type GeoGateState = {
  mode: GeoGateMode;
  allowIps: string[];
  updatedAt: string;
  note: string;
};

export const GEO_GATE_MAX_IPS = 50;
const MAX_FILE_BYTES = 8192;

export function geoGateFilePath(): string {
  return process.env.GEO_GATE_FILE || path.join(process.cwd(), "data", "geo-gate.json");
}

export function defaultGeoGateState(): GeoGateState {
  return { mode: "enforce", allowIps: [], updatedAt: "", note: "" };
}

/** 只收精确 IPv4/IPv6 地址，不收 CIDR / 主机名 / 带端口写法 */
export function normalizeGeoGateIp(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const ip = raw.trim();
  if (!ip || ip.length > 64) return null;
  return isIP(ip) ? ip : null;
}

export function parseGeoGateState(raw: unknown): GeoGateState {
  const fallback = defaultGeoGateState();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return fallback;
  const obj = raw as Record<string, unknown>;
  const mode: GeoGateMode = obj.mode === "bypass" ? "bypass" : "enforce";
  const seen = new Set<string>();
  const allowIps: string[] = [];
  if (Array.isArray(obj.allowIps)) {
    for (const item of obj.allowIps) {
      const ip = normalizeGeoGateIp(item);
      if (!ip || seen.has(ip)) continue;
      seen.add(ip);
      allowIps.push(ip);
      if (allowIps.length >= GEO_GATE_MAX_IPS) break;
    }
  }
  const updatedAt =
    typeof obj.updatedAt === "string" && /^\d{4}-\d{2}-\d{2}T/.test(obj.updatedAt)
      ? obj.updatedAt
      : "";
  const note = typeof obj.note === "string" ? obj.note.slice(0, 80) : "";
  return { mode, allowIps, updatedAt, note };
}

export async function readGeoGateState(filePath = geoGateFilePath()): Promise<GeoGateState> {
  try {
    const buf = await fs.readFile(filePath, "utf8");
    if (buf.length > MAX_FILE_BYTES) return defaultGeoGateState();
    return parseGeoGateState(JSON.parse(buf));
  } catch {
    return defaultGeoGateState();
  }
}

export async function writeGeoGateState(
  next: Omit<GeoGateState, "updatedAt"> & { updatedAt?: string },
  filePath = geoGateFilePath()
): Promise<GeoGateState> {
  const state = parseGeoGateState({
    mode: next.mode,
    allowIps: next.allowIps,
    note: next.note,
    updatedAt: new Date().toISOString(),
  });
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  try {
    await fs.writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o644,
    });
    await fs.rename(tmp, filePath);
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
  return state;
}
