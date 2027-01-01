/**
 * 官方榜单入库与节流：把 official-rank.ts 取回的「平台 TOP3 + 我方推广链」发布到站点。
 *
 * 落库形态：
 * - 频道 official-rank（defaults.ts 种子「官方热榜」），source_name 固定 OFFICIAL_RANK_SOURCE_NAME；
 * - 每条商品一条帖（status=published），标题带「京东热销榜TOP1｜…」前缀（≤120 码点）；
 * - post_links 直接写 provider=jd/tb/pdd + target_url=我方推广链（/go 走白名单放行，
 *   列表按 monetizable DESC 优先）；不经过 ingest 的正文转链（避免再次请求网关）；
 * - expires_at = 发布后 24h 且 expiry_confidence=2：过期自动从列表/详情下架，无需删库；
 * - 指纹 = 平台 + 东八区日期 + 商品稳定键（officialRankStableKey：pdd 用 goodsId，
 *   京东/淘宝用归一化标题+价格，规避 itemId/转链链接每批漂移）；同一天同一商品只发一条，
 *   非过期同 source_url 也跳过；再加 24h 窗口相似标题兜底（防 key 未来再漂移）。
 * - 不发推送（dispatchPost）：榜单每轮变化会刷屏，与现有日报/热点推送解耦。
 *
 * 入口：
 * - runOfficialRank({ dryRun, platforms })：手动/验证用（worker 路由 officialRank 选项）；
 * - runOfficialRankIfDue()：worker 主通道每轮末尾调用，按 OFFICIAL_RANK_INTERVAL_MIN（默认 60）节流。
 */
import { all, one, run, transaction } from "./db.ts";
import { findDuplicate } from "./dedupe.ts";
import { parseStamp, stamp } from "./format.ts";
import { tryLock } from "./lock.ts";
import { isStorableImage } from "./post-images.ts";
import {
  buildOfficialRankContent,
  buildOfficialRankFingerprint,
  buildOfficialRankTitle,
  collectOfficialRank,
  OFFICIAL_RANK_CHANNEL_SLUG,
  OFFICIAL_RANK_DEDUPE_HOURS,
  OFFICIAL_RANK_SOURCE_NAME,
  OFFICIAL_RANK_TTL_HOURS,
  OFFICIAL_RANK_TOP_N,
  officialPlatformName,
  officialRankStableKey,
  readOfficialRankConfigs,
  type CollectOptions,
  type OfficialPlatform,
  type OfficialRankConfigs,
  type OfficialRankItem,
} from "./official-rank.ts";

export const OFFICIAL_RANK_LAST_RUN_KEY = "official_rank:last_run";
const DEFAULT_INTERVAL_MIN = 60;
const MIN_INTERVAL_MIN = 5;
const PLATFORMS: readonly OfficialPlatform[] = ["jd", "tb", "pdd"];

export type OfficialRankPublishRecord = {
  platform: OfficialPlatform;
  rank: number;
  title: string;
  price: number | null;
  commissionRate: number | null;
  fingerprint: string;
  status: "published" | "duplicate" | "planned" | "error";
  postId?: number | undefined;
  linkId?: number | undefined;
  reason?: string | undefined;
};

export type OfficialRankPlatformReport = {
  platform: OfficialPlatform;
  status: "ok" | "disabled" | "error";
  listName: string;
  candidates: number;
  error?: string | undefined;
  records: OfficialRankPublishRecord[];
};

export type OfficialRankRunResult = {
  ranAt: string;
  dryRun: boolean;
  throttled?: boolean | undefined;
  channelId: number;
  platforms: OfficialRankPlatformReport[];
  publishedCount: number;
};

export type OfficialRankRunOptions = {
  dryRun?: boolean | undefined;
  platforms?: readonly string[] | undefined;
  fetchImpl?: typeof fetch | undefined;
  nowMs?: number | undefined;
  configs?: OfficialRankConfigs | undefined;
  collectOptions?: CollectOptions | undefined;
};

function intervalMinutes(): number {
  const raw = process.env.OFFICIAL_RANK_INTERVAL_MIN;
  if (!raw || !raw.trim()) return DEFAULT_INTERVAL_MIN;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return DEFAULT_INTERVAL_MIN;
  return Math.min(1440, Math.max(MIN_INTERVAL_MIN, Math.floor(parsed)));
}

function normalizePlatforms(input: readonly string[] | undefined): OfficialPlatform[] {
  if (!input || !input.length) return [...PLATFORMS];
  const wanted = new Set(input.map((p) => String(p).toLowerCase()));
  const filtered = PLATFORMS.filter((p) => wanted.has(p));
  // 显式传入但全是非法平台名时回退全平台，避免静默空跑（docs/features/official-rank.md）
  return filtered.length ? filtered : [...PLATFORMS];
}

async function resolveChannelId(): Promise<number> {
  const row = await one<{ id: number }>(`SELECT id FROM channels WHERE slug = ? LIMIT 1`, [
    OFFICIAL_RANK_CHANNEL_SLUG,
  ]);
  return Number(row?.id ?? 0);
}

async function alreadyPublished(
  plan: PublishPlan,
  channelId: number,
  nowMs: number
): Promise<boolean> {
  const nowStamp = stamp(new Date(nowMs));
  const byFp = await one<{ id: number }>(`SELECT id FROM posts WHERE fingerprint = ? LIMIT 1`, [
    plan.fingerprint,
  ]);
  if (byFp?.id) return true;
  const live = await one<{ id: number }>(
    `SELECT id FROM posts
      WHERE channel_id = ? AND source_name = ? AND source_url = ?
        AND status = 'published'
        AND (expires_at = '' OR expiry_confidence <> 2 OR expires_at > ?)
      LIMIT 1`,
    [channelId, OFFICIAL_RANK_SOURCE_NAME, plan.sourceUrl, nowStamp]
  );
  if (live?.id) return true;
  // 2026-12-31 用户指令：官方热榜自动内容去重——第三道判据，24h 窗口内按相似标题兜底
  // （京东 itemId / 转链 materialUrl 每批漂移，key 与 source_url 都可能失效，这里兜住同款连发）。
  const dedupeWindowStamp = stamp(new Date(nowMs - OFFICIAL_RANK_DEDUPE_HOURS * 3_600_000));
  const recent = await all<{ id: number; title: string; price: number | null }>(
    `SELECT id, title, price FROM posts
      WHERE channel_id = ? AND source_name = ? AND platform = ?
        AND status = 'published'
        AND published_at > ?`,
    [channelId, OFFICIAL_RANK_SOURCE_NAME, plan.item.platform, dedupeWindowStamp]
  );
  return findDuplicate(plan.title, recent, 0.82, { price: plan.item.price ?? undefined }) !== null;
}

type PublishPlan = {
  item: OfficialRankItem;
  fingerprint: string;
  title: string;
  content: string;
  image: string;
  sourceUrl: string;
  label: string;
  platformName: string;
  publishedAt: string;
  expiresAt: string;
};

function buildPublishPlan(item: OfficialRankItem, nowMs: number): PublishPlan {
  const publishedAt = stamp(new Date(nowMs));
  const expiresAt = stamp(new Date(nowMs + OFFICIAL_RANK_TTL_HOURS * 3_600_000));
  const platformName = officialPlatformName(item.platform);
  const image = isStorableImage(item.image) ? item.image : "";
  return {
    item,
    // 2026-12-31 用户指令：指纹键改用商品稳定键（同一天同商品只发一条）
    fingerprint: buildOfficialRankFingerprint(item.platform, officialRankStableKey(item), nowMs),
    title: buildOfficialRankTitle(item),
    content: buildOfficialRankContent(item, { nowMs }),
    image,
    sourceUrl: item.productUrl || item.promoUrl,
    label: `${platformName}直达链接`,
    platformName,
    publishedAt,
    expiresAt,
  };
}

async function insertOfficialRankPost(
  channelId: number,
  plan: PublishPlan
): Promise<{ postId: number; linkId: number }> {
  const { item } = plan;
  return transaction((db) => {
    db.run(
      `INSERT INTO posts (channel_id, title, content, image, source_name, source_url, author, platform, price,
        price_flag, status, is_pinned, is_ad, hot, pv, published_at, expires_at, expiry_confidence, fingerprint, created_at)
       VALUES (?, ?, ?, ?, ?, ?, '', ?, ?, '', 'published', 0, 0, 0, 0, ?, ?, 2, ?, ?)`,
      [
        channelId,
        plan.title,
        plan.content,
        plan.image,
        OFFICIAL_RANK_SOURCE_NAME,
        plan.sourceUrl,
        plan.platformName,
        item.price,
        plan.publishedAt,
        plan.expiresAt,
        plan.fingerprint,
        plan.publishedAt,
      ]
    );
    const postRes = db.exec("SELECT last_insert_rowid() AS id");
    const postId = Number(postRes[0]?.values?.[0]?.[0] ?? 0);
    if (!postId) throw new Error("official rank insert post failed");
    db.run(
      `INSERT INTO post_links (post_id, raw_url, target_url, label, clicks, provider)
       VALUES (?, ?, ?, ?, 0, ?)`,
      [postId, plan.sourceUrl, item.promoUrl, plan.label, item.provider]
    );
    const linkRes = db.exec("SELECT last_insert_rowid() AS id");
    const linkId = Number(linkRes[0]?.values?.[0]?.[0] ?? 0);
    if (!linkId) throw new Error("official rank insert link failed");
    return { postId, linkId };
  });
}

async function publishPlatformItems(
  channelId: number,
  platform: OfficialPlatform,
  items: readonly OfficialRankItem[],
  nowMs: number,
  dryRun: boolean
): Promise<OfficialRankPublishRecord[]> {
  const records: OfficialRankPublishRecord[] = [];
  for (const item of items.slice(0, OFFICIAL_RANK_TOP_N)) {
    const plan = buildPublishPlan(item, nowMs);
    const base = {
      platform,
      rank: item.rank,
      title: plan.title,
      price: item.price,
      commissionRate: item.commissionRate,
      fingerprint: plan.fingerprint,
    };
    try {
      const dup = await alreadyPublished(plan, channelId, nowMs);
      if (dup) {
        records.push({ ...base, status: "duplicate" });
        continue;
      }
      if (dryRun) {
        records.push({ ...base, status: "planned" });
        continue;
      }
      const { postId, linkId } = await insertOfficialRankPost(channelId, plan);
      records.push({ ...base, status: "published", postId, linkId });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      records.push({ ...base, status: "error", reason: message.slice(0, 160) });
    }
  }
  return records;
}

export async function runOfficialRank(
  options: OfficialRankRunOptions = {}
): Promise<OfficialRankRunResult> {
  const nowMs = options.nowMs ?? Date.now();
  const dryRun = options.dryRun === true;
  const ranAt = stamp(new Date(nowMs));
  const release = tryLock("official-rank");
  if (!release) {
    return {
      ranAt,
      dryRun,
      throttled: true,
      channelId: 0,
      platforms: [],
      publishedCount: 0,
    };
  }
  try {
    const channelId = await resolveChannelId();
    if (!channelId) {
      throw new Error("缺少 official-rank 频道，请确认 ensureDefaults 已执行");
    }
    const configs = options.configs ?? readOfficialRankConfigs();
    const platforms = normalizePlatforms(options.platforms);
    const collectOpts: CollectOptions = {
      fetchImpl: options.fetchImpl,
      nowMs,
      ...(options.collectOptions ?? {}),
    };
    const reports: OfficialRankPlatformReport[] = [];
    let publishedCount = 0;
    for (const platform of platforms) {
      const collected = await collectOfficialRank(platform, configs, collectOpts);
      const records = collected.items.length
        ? await publishPlatformItems(channelId, platform, collected.items, nowMs, dryRun)
        : [];
      publishedCount += records.filter((r) => r.status === "published").length;
      reports.push({
        platform,
        status: collected.status,
        listName: collected.listName,
        candidates: collected.items.length,
        ...(collected.error ? { error: collected.error } : {}),
        records,
      });
    }
    return { ranAt, dryRun, channelId, platforms: reports, publishedCount };
  } finally {
    release();
  }
}

/** worker 主通道每轮末尾调用：距上次尝试不足间隔则直接跳过（含失败尝试，避免每 5 分钟重打网关） */
export async function runOfficialRankIfDue(
  options: OfficialRankRunOptions = {}
): Promise<OfficialRankRunResult | null> {
  // 节流判定与 last_run 落库必须共用同一个时钟：options.nowMs 注入时两处都用它，
  // 否则「按注入时间判是否到点、却按真实时间记账」，下一轮节流窗口整体错位。
  const nowMs = options.nowMs ?? Date.now();
  const interval = intervalMinutes();
  const row = await one<{ v: string }>(`SELECT v FROM channels_meta WHERE k = ? LIMIT 1`, [
    OFFICIAL_RANK_LAST_RUN_KEY,
  ]);
  if (row?.v) {
    const last = parseStamp(row.v);
    const lastMs = last instanceof Date ? last.getTime() : Number.NaN;
    if (Number.isFinite(lastMs) && nowMs - lastMs < interval * 60_000) return null;
  }
  let result: OfficialRankRunResult;
  try {
    result = await runOfficialRank(options);
  } catch (err) {
    console.warn(
      JSON.stringify({
        event: "official_rank_failed",
        reason: err instanceof Error ? err.message.slice(0, 160) : "unknown",
      })
    );
    result = {
      ranAt: stamp(),
      dryRun: options.dryRun === true,
      channelId: 0,
      platforms: [],
      publishedCount: 0,
    };
  }
  const allDisabled =
    result.platforms.length > 0 && result.platforms.every((p) => p.status === "disabled");
  if (options.dryRun !== true && !result.throttled && !allDisabled) {
    const marker = stamp(new Date(nowMs));
    await run(
      `INSERT INTO channels_meta (k, v) VALUES (?, ?)
       ON CONFLICT(k) DO UPDATE SET v = excluded.v`,
      [OFFICIAL_RANK_LAST_RUN_KEY, marker]
    );
  }
  return result;
}
