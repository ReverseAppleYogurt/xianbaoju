import crypto from "node:crypto";
import { flushNow, insert, one, run, transaction, withWriteBatch } from "./db";
import { fetchSource, type RawItem } from "./fetchers";
import { extractPrice, extractPriceFromContent, hasRisk, rewriteTitle, shortenTitle } from "./ai";
import {
  CJX8_DELETE_REASON,
  findCjx8DuplicateMatchesPrepared,
  isCjx8SourceUrl,
  isDeletableNonCjx8Duplicate,
  prepareCjx8Candidate,
  resolveCjx8DuplicateMatches,
  type Cjx8DedupePost,
  type PreparedCjx8Candidate,
} from "./dedupe-cjx8";
import { inferPlatform } from "./post-platforms";
import { flagForPrice } from "./post-price";
import { parsePostExpiry } from "./post-expiry";
import { isAllowedUrl, safeHost } from "./allowlist";
import { publish } from "./bus";
import { dispatchPost } from "./push";
import { stamp, stampMinutesAgo, parseStamp } from "./format";
import {
  getChannelBySlug,
  getPost,
  getPostIdByFingerprint,
  getRecentTitles,
  getSimilarTitles,
  getSource,
  getSourcePostTitles,
  getSourcePostUrls,
  getSources,
  isDeletedFingerprint,
  deletePost,
  recordSourceRun,
} from "./queries";
import { stripTags } from "./html";
import { extractAnchorHrefs } from "./affiliate.ts";
import { convertAndStoreAffiliateLinks, INGEST_AFFILIATE_BUDGET_MS } from "./affiliate-store.ts";
import { isJdShortLink } from "./jd-union-pure.ts";
import { isNonJdUpstreamAffiliateLink, linkLabel, pickShopLink } from "./shop-link.ts";
import { tryLock } from "./lock";
import { pickChannelSlug } from "./routing";
import { imageHash, isStorableImage } from "./post-images";
import { saveUpstreamComments } from "./upstream-comments";
import { IXBK_COMMENT_SOURCE } from "./ixbk-comments";
import { isCjx8PostUrl } from "./cjx8-comments";
import { syncCjx8Comments } from "./cjx8-comment-sync";
import { selectDueSources } from "./schedule-policy.ts";

/**
 * 入库标题上限。
 *
 * 30 字是「列表卡片够看」的长度，不是「标题真实长度」：聚合站的长标题被压到 30 字后
 * 尾部商品名/价格全丢，且省略号会写进库。120 字足以容纳实测最长的完整商品标题，
 * 又不至于让一条标题变成一段正文。
 */
const TITLE_MAX_CHARS = 120;

/** 批内 FTS 召回候选的 prepared 缓存上限：到顶即清空，避免长批次无界增长 */
const PREPARED_CACHE_LIMIT = 1000;

export type IngestResult = {
  sourceId: number;
  sourceName: string;
  fetched: number;
  added: number;
  skipped: number;
  error: string;
  pushed: number;
  busy?: boolean;
};

export type IngestBatch = {
  added: number;
  skipped: number;
  pushed: number;
  ids: number[];
};

function fingerprint(sourceId: number, item: RawItem): string {
  const raw = `${sourceId}:${item.url || item.title}`;
  return crypto.createHash("sha1").update(raw).digest("hex");
}

/**
 * cjx8 优先去重的删除前复核：逐条从库里重读，仅保留可安全物理删除的非 cjx8 帖。
 * 置顶/广告/非 published/后台手建帖一律豁免，防止去重把运营内容误删。
 */
async function removableNonCjx8Ids(ids: readonly number[]): Promise<number[]> {
  const out: number[] = [];
  for (const id of ids) {
    const row = await one<Cjx8DedupePost>(
      `SELECT id, title, price, source_url, source_name, status, is_pinned, is_ad
       FROM posts WHERE id = ?`,
      [id]
    );
    if (row && isDeletableNonCjx8Duplicate(row)) out.push(id);
  }
  return out;
}

/**
 * 替换式去重前的推送史检查：待删除的非 cjx8 旧帖是否已有 push_logs 记录。
 *
 * 必须在 deletePost 之前调用——deletePost 会连同旧帖的 push_logs 一并物理删除。
 * 只认 status='ok'（真正送达过）的记录：旧帖只有 error 行说明从未触达用户，
 * 本次 cjx8 替换后应照常推送新帖；旧帖曾 ok 推送过则不再二次推送；
 * 完全没有记录（入站时 push 关闭 / 无通道 / 被合并）则照常推送新帖。
 */
export async function replacementHadPushLogs(ids: readonly number[]): Promise<boolean> {
  const valid = ids.filter((id) => Number.isInteger(id) && id > 0);
  if (!valid.length) return false;
  const placeholders = valid.map(() => "?").join(", ");
  const row = await one<{ c: number }>(
    `SELECT COUNT(*) AS c FROM push_logs WHERE post_id IN (${placeholders}) AND status = 'ok'`,
    valid
  );
  return Number(row?.c ?? 0) > 0;
}

/** 来源发布时间解析：只有「格式合法（YYYY-MM-DD HH:mm:ss）且不晚于当前时间」才采用，
 *  否则回落为抓取时间。防源站时间在未来的脏数据把帖子钉在列表顶部。 */
function resolvePublishedAt(raw?: string): string {
  if (raw && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(raw)) {
    const d = parseStamp(raw);
    if (Number.isFinite(d.getTime()) && d.getTime() <= Date.now()) return raw;
  }
  return stampMinutesAgo(0);
}

/** 外部导入来源的合成 ID（保证与内置源不冲突，且跨进程稳定） */
export function externalSourceId(sourceName: string): number {
  const hash = crypto.createHash("sha1").update(sourceName).digest();
  return 100000 + (hash.readUInt32BE(0) % 800000);
}

/**
 * 直达链接白名单校验：非白名单域名时返回 null，调用处跳过落库。
 * 之前静默替换成平台首页（甚至固定京东）——伪造的「直达链接」会误导用户，
 * 点击统计也全部失真；宁可没有按钮，也不放假链接。
 */
function safeLink(item: RawItem, sourceUrl: string): string | null {
  const sourceHost = safeHost(sourceUrl);
  // 上游联盟自己的推广短链不落直达链接：未转链时点击会把佣金送给上游（我方 0 收益）。
  // 京东仍用窄判定 isJdShortLink（7 位以上 token，保护存量 u.jd.com/abc 普通链接）；
  // 淘宝客 s.click.taobao.com/uland/tb.cn 与多多进宝 p.pinduoduo.com 用独立判定补齐，
  // 避免 /go 侧虽拦但库里仍在新增（2026-11-17 扫描 H2）。
  if (item.url && isJdShortLink(item.url)) return null;
  if (item.url && isNonJdUpstreamAffiliateLink(item.url)) return null;
  if (item.url && isAllowedUrl(item.url, sourceHost ? [sourceHost] : [])) return item.url;
  return null;
}

/* 商品落地页识别与按钮文案统一在 src/lib/shop-link.ts（脚本也要复用同一套规则） */

/**
 * 入库项：RawItem + 转链专用候选 URL。
 *
 * /api/import 会先 stripTags，<a href> 在 description 里已经没了；调用方把提取出的 href
 * 放在这里**只喂转链**，不拼进 posts.content，正文展示与 FTS 语义完全不变。
 */
type IngestItem = RawItem & { affiliateUrls?: readonly string[] | undefined };

type IngestInput = {
  sourceId: number;
  sourceName: string;
  sourceUrl: string;
  channelId: number;
  platform?: string;
  items: IngestItem[];
  push?: boolean;
};

/**
 * 把一批原始条目走完「标题重写 → 风险过滤 → 去重 → 入库 → SSE → 推送」。
 * 供内部采集（runSource）与外部导入（/api/import）共用。
 *
 * 一轮采集 = 一个写批次：批内 insert 只落盘，结束统一失效一次读缓存。
 * 批次按异步上下文隔离（AsyncLocalStorage），其它请求的写不受影响；
 * 异常路径也会在 finally 里统一失效，不存在「深度残留导致永久不失效」。
 */
export async function ingestItems(input: IngestInput): Promise<IngestBatch> {
  return withWriteBatch(() => ingestItemsInner(input));
}

async function ingestItemsInner(input: IngestInput): Promise<IngestBatch> {
  const { sourceId, sourceName, sourceUrl, channelId, platform: sourcePlatform } = input;
  // 候选池 = 最近 300 条（批首一次性 prepared）∪ 全文索引召回的相近标题（按 id 惰性缓存）。
  // 最近池同时维护 id 集合，供 FTS 行去重、插入即可见与删除即摘除。
  const recentCandidates: PreparedCjx8Candidate[] = (await getRecentTitles(300)).map(
    prepareCjx8Candidate
  );
  const recentIds = new Set<number>(recentCandidates.map((row) => row.id));
  const preparedCache = new Map<number, PreparedCjx8Candidate>();
  const seen = new Set<string>();
  const channelCache = new Map<string, number>();
  const ids: number[] = [];
  let added = 0;
  let skipped = 0;
  let pushed = 0;

  // 作者优先于栏目：同一个「微博线报」栏目里，不同博主应该落到各自的频道
  const resolveChannel = async (category?: string, author?: string): Promise<number> => {
    const slug = pickChannelSlug(category, author);
    if (!slug) return channelId;
    if (channelCache.has(slug)) return channelCache.get(slug)!;
    const channel = await getChannelBySlug(slug);
    const id = channel?.id ?? channelId;
    channelCache.set(slug, id);
    return id;
  };

  /**
   * 重复内容不重复入库，但作者信息是新的：既有条目若还压在「源默认频道」里
   * （早期没有作者路由时入库的），顺手把它归位到作者频道，否则那个频道永远是空的。
   * 只动 channel_id，标题/正文/时间都不碰，可重复执行。
   */
  const rerouteIfNeeded = async (postId: number, item: RawItem) => {
    const authorChannel = await resolveChannel(item.category, item.author);
    if (authorChannel === channelId) return;
    const existing = await one<{ channel_id: number }>(
      `SELECT channel_id FROM posts WHERE id = ?`,
      [postId]
    );
    if (existing && Number(existing.channel_id) === channelId) {
      await run(`UPDATE posts SET channel_id = ? WHERE id = ?`, [authorChannel, postId]);
    }
  };

  /**
   * 源站列表把已入库帖标成失效（dead class）时，自动抬到失效阈值以上（60 > 50），
   * 让这类帖立即从列表/热榜消失，无需人工。评分脚本重算时会保留 source_dead（见 post-validity）。
   */
  /** 已删除/被替换的帖子从本批候选池摘除，避免后续条目命中陈旧行 */
  const removeFromPool = (id: number) => {
    const idx = recentCandidates.findIndex((row) => row.id === id);
    if (idx >= 0) recentCandidates.splice(idx, 1);
    recentIds.delete(id);
    preparedCache.delete(id);
  };

  /** 删除已复核的非 cjx8 重复帖，并从本批候选池摘除，避免后续条目命中陈旧行 */
  const deleteNonCjx8Duplicates = async (ids: readonly number[]): Promise<boolean> => {
    const removable = await removableNonCjx8Ids(ids);
    let ok = removable.length > 0;
    for (const id of removable) {
      try {
        await deletePost(id, { reason: CJX8_DELETE_REASON });
        removeFromPool(id);
      } catch (err) {
        console.error("[cjx8-dedupe] 删除非 cjx8 重复帖失败", id, err);
        ok = false;
      }
    }
    return ok;
  };

  const markSourceDead = async (postId: number) => {
    await run(
      `UPDATE posts SET
         invalid_score = MAX(invalid_score, 60),
         invalid_reason = CASE
           WHEN invalid_reason LIKE '%source_dead%' THEN invalid_reason
           WHEN invalid_reason = '' THEN 'source_dead'
           ELSE invalid_reason || ',source_dead' END,
         invalid_checked_at = ?
       WHERE id = ? AND status = 'published' AND invalid_score < 60`,
      [stamp(), postId]
    );
  };

  for (const item of input.items) {
    if (!item.title) {
      skipped++;
      continue;
    }
    if (hasRisk(item.title)) {
      skipped++;
      continue;
    }

    const fp = fingerprint(sourceId, item);
    // 黑名单优先：物理删除过的帖（如「商品不在推广中」）不再重新入库，
    // 否则活跃源每分钟原样返回，删除后几秒就被灌回，形成删-采-删循环。
    if (!seen.has(fp) && (await isDeletedFingerprint(fp))) {
      skipped++;
      continue;
    }
    const sameSourceId = seen.has(fp) ? undefined : await getPostIdByFingerprint(fp);
    if (seen.has(fp) || sameSourceId) {
      // 同源同 URL 的老条目：早期入库时可能还没有作者，按本次列表项补一次频道归位
      if (sameSourceId) {
        // 源站这次把它标成失效 → 自动写入失效评分（无需人工）
        if (item.dead) await markSourceDead(sameSourceId);
        await rerouteIfNeeded(sameSourceId, item);
      }
      skipped++;
      continue;
    }
    // 源站标记失效且库中没有的条目：不新增入库（与原 skipDead 行为一致）
    if (item.dead) {
      skipped++;
      continue;
    }
    seen.add(fp);

    // A3：真实入库路径只走注册表推断（显式 > 文本别名 > URL host），
    // 不能只调 ai.detectPlatform(title)——它会漏掉 description/URL 兜底，形成「测过但没生效」的孤岛。
    const platform = inferPlatform({
      explicit: item.platform || sourcePlatform,
      title: item.title,
      description: item.description,
      url: item.url,
    });
    // 入库存完整标题：原来所有来源一律压到 30 字，聚合站的长标题会被永久截成
    // 「…微压瘦腿袜69.9元，…」，省略号连尾巴一起进了库。列表卡片仍在展示层
    // 单行省略（.item-title），详情页 h1 正常换行显示全文。
    const { title } = await rewriteTitle(item.title, platform, TITLE_MAX_CHARS);
    if (!title) {
      skipped++;
      continue;
    }
    // 去重口径：入库标题存完整版（上限 120 字），比对时由 core 统一截到 30 个码点，
    // 与历史库口径一致——直接拿完整标题比对会让「同款不同博主改写」的相似度掉到
    // 0.82 以下，等于把去重关掉。shortenTitle 现在只作 FTS 召回查询键，不再逐行预处理候选。
    const dedupeKey = shortenTitle(title);

    // 候选池 = 最近 300 条 ∪ 全文索引召回的相近标题（全库，不限时间窗口）
    // 必须带上候选的 price：否则「同款更好价」在入库路线径上仍会被 0.82 的相似度判重丢掉
    // （dedupe.ts 的价格豁免只有在两边都有价格时才生效）。
    const extra: PreparedCjx8Candidate[] = [];
    for (const row of await getSimilarTitles(dedupeKey)) {
      if (recentIds.has(row.id)) continue;
      let prepared = preparedCache.get(row.id);
      if (!prepared) {
        if (preparedCache.size >= PREPARED_CACHE_LIMIT) preparedCache.clear();
        prepared = prepareCjx8Candidate(row);
        preparedCache.set(row.id, prepared);
      }
      extra.push(prepared);
    }
    const pool = extra.length ? recentCandidates.concat(extra) : recentCandidates;
    const matches = findCjx8DuplicateMatchesPrepared({ title, price: item.price ?? null }, pool);
    // 入站 cjx8 替换纯非 cjx8 旧帖且旧帖已推送过时置 true：本次照常入库/SSE，但跳过 dispatchPost
    let suppressPush = false;
    if (matches.length > 0) {
      const incomingIsCjx8 = isCjx8SourceUrl(item.url || sourceUrl);
      const plan = resolveCjx8DuplicateMatches(incomingIsCjx8, matches);
      if (plan.keepId !== undefined) {
        // 已有 cjx8 帖（或本次为非 cjx8）：保留既有帖并跳过本次条目。
        // cjx8 命中 cjx8 时顺带清理命中的非 cjx8 重复行（仅副作用，删除结果不影响保留结论）。
        if (incomingIsCjx8 && plan.deleteIds.length > 0) {
          await deleteNonCjx8Duplicates(plan.deleteIds);
        }
        await rerouteIfNeeded(plan.keepId, item);
        skipped++;
        continue;
      }
      // cjx8 条目命中非 cjx8 旧帖：物理删除旧帖并写 deleted_fingerprints
      //（原因 cjx8-dedupe）止住删-采-删，再让本次 cjx8 条目正常入库；任一删除失败则保守跳过。
      // 删前先查旧帖是否已有 push_logs：旧帖曾推送过则本次替换后不再二次推送，防同一条线报推两次。
      if (plan.deleteIds.length > 0) {
        suppressPush = await replacementHadPushLogs(plan.deleteIds);
      }
      const deletedAll =
        plan.deleteIds.length > 0 ? await deleteNonCjx8Duplicates(plan.deleteIds) : false;
      if (!deletedAll) {
        skipped++;
        continue;
      }
    }

    // 标题抽价优先级不变；标题没有强价格语境时回退正文（先 stripTags 去标签，只取前 300 字）
    const price =
      item.price ??
      extractPrice(item.title) ??
      extractPriceFromContent(stripTags(String(item.description ?? "")).slice(0, 300));
    // 价格可信度标记：只打标不改值（货号误判 / 万元级真商品），见 post-price.ts
    const priceFlag = flagForPrice(price, title);
    // 来源站给了原始发布时间（补历史存档用）就照它入库，否则用抓取时间
    const publishedAt = resolvePublishedAt(item.publishedAt);
    const postChannelId = await resolveChannel(item.category, item.author);
    const body = stripTags(item.description ?? "");
    // 只存纯正文。以前还拼了「来源：… / 抓取时间：…」两行模板，但详情页已经用
    // source_name / published_at 字段单独渲染，这串模板纯属冗余：它会被
    // 悬停预览带出来干扰阅读、被 FTS 索引成高频噪声词、还占 RSC payload。
    const content = body || title;
    // 单图老帖也要过安全校验：posts.image 会经 legacy 回退直接进入详情页与 og:image
    const leadImage = isStorableImage(item.image ?? "") ? String(item.image) : "";

    // 过期解析（方案 §10.3 阶段 5）：以「发布时刻」为基准推断「今晚/D日」，避免补历史帖时错算。
    // 低置信只记 1（仅提示，不写时间），只有 high 才写 expiresAt 并允许展示端隐藏。
    const expiry = parsePostExpiry({ title, content }, new Date(publishedAt.replace(" ", "T")));
    const expiresAt = expiry.confidence === "high" ? expiry.expiresAt : "";
    const expiryConfidence = expiry.confidence === "high" ? 2 : expiry.confidence === "low" ? 1 : 0;

    const id = await insert(
      `INSERT INTO posts (channel_id, title, content, image, source_name, source_url, author, platform, price,
        price_flag, status, is_pinned, is_ad, hot, pv, published_at, expires_at, expiry_confidence, fingerprint, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'published', 0, 0, 0, 0, ?, ?, ?, ?, ?)`,
      [
        postChannelId,
        title,
        content,
        leadImage,
        sourceName,
        item.url || sourceUrl,
        item.author?.trim() ?? "",
        platform,
        price,
        priceFlag,
        publishedAt,
        expiresAt,
        expiryConfidence,
        fp,
        publishedAt,
      ]
    );

    if (!id) {
      skipped++;
      continue;
    }

    // 图集：新采集优先用 item.images，老源只有单图时也落一条，详情页逻辑保持统一
    const gallery = (item.images?.length ? item.images : item.image ? [item.image] : [])
      .filter(isStorableImage)
      .slice(0, 9);
    if (gallery.length) {
      const createdAt = stamp();
      const source = item.images?.length ? "collect" : "legacy";
      // 同步事务：回调里没有 await，别的请求写入不会被卷进本事务；
      // 整批只 persist / 失效缓存一次，不再是每张图各一次。
      try {
        await transaction((db) => {
          for (let i = 0; i < gallery.length; i++) {
            db.run(
              `INSERT OR IGNORE INTO post_images (post_id, url, sort, source, hash, status, created_at)
               VALUES (?, ?, ?, ?, ?, 'ok', ?)`,
              [id, gallery[i], i, source, imageHash(gallery[i]), createdAt]
            );
          }
        });
      } catch (err) {
        // 帖子已在独立事务里入库：图集失败只降级，不能中断整轮采集
        // （旧写法会把异常冒泡出 for 循环，导致 SSE/推送/统计整批不执行）。
        console.warn(
          JSON.stringify({
            event: "gallery_write_failed",
            postId: id,
            reason: err instanceof Error ? err.message : String(err),
          })
        );
      }
    }

    /**
     * 上游评论：详情页同一次请求已经抓好，这里只做去重落库。
     * 失败只降级（帖子已入库），不能因为评论写失败把整轮采集打断。
     */
    if (item.comments?.length) {
      try {
        await saveUpstreamComments(id, IXBK_COMMENT_SOURCE, item.comments);
      } catch (err) {
        console.warn(
          JSON.stringify({
            event: "upstream_comments_failed",
            postId: id,
            reason: err instanceof Error ? err.message : String(err),
          })
        );
      }
    } else if (isCjx8PostUrl(item.url)) {
      /**
       * cjx8 官方 OpenAPI 不返回评论，评论只在帖子页 /post/<id> 的 HTML 里。
       *
       * 2026-11-18 起默认关闭此回访：cjx8 官方要求只走 openapi，详情页 /post/<id>
       * 的回访被判为乱请求并已收到投诉。只有显式 CJX8_COMMENT_SYNC=1 才启用
       * （严格等于 "1"，fail-closed）；默认跳过，仅打审计日志，方便线上核对运行态。
       * 确需补评论走 worker/run 的 backfillComments 受控出口（无 cron 自动触发）。
       */
      if (process.env.CJX8_COMMENT_SYNC === "1") {
        try {
          await syncCjx8Comments(id, String(item.url), publishedAt);
        } catch (err) {
          console.warn(
            JSON.stringify({
              event: "cjx8_comments_failed",
              postId: id,
              url: item.url,
              reason: err instanceof Error ? err.message : String(err),
            })
          );
        }
      } else {
        console.info(
          JSON.stringify({
            event: "cjx8_comment_sync_skipped",
            postId: id,
            url: item.url,
          })
        );
      }
    }

    /**
     * 落地链接优先级：正文里的商品页实链 > 来源页（item.url）。
     *
     * 以前固定用 item.url，而聚合站的 item.url 是「线报详情页」（cjx8 / news.ixbk.net）：
     * 用户点「直达」还要再点一次才能进商品页，转换率与点击统计全部失真。
     * 用商品页实链后，同一个 raw_url 既是按钮目标、也是转链 UPDATE 的匹配键，
     * 凭据到位后原地升级成推广链，不会再插第二行。
     */
    const shopLink = pickShopLink(content);
    const fallbackLink = safeLink(item, sourceUrl);
    const link = shopLink ?? fallbackLink;
    // 非白名单链接不落 post_links：详情页没有 link 行就不渲染「直达」按钮
    if (link) {
      await insert(
        `INSERT INTO post_links (post_id, raw_url, target_url, label, clicks)
         VALUES (?, ?, ?, ?, 0)`,
        [id, shopLink ?? item.url ?? link, link, linkLabel(platform, link)]
      );
    }

    // 联盟转链（京东/拼多多/淘宝）：仅 converted 且过白名单才写 post_links。
    // 单帖预算 5s：宁可这帖先不转交给 backfill 补，也不能把整批入库拖到分钟级。
    // 输入 = 正文 URL 字面量 + 来源 URL（item.url / sourceUrl）+ stripTags 前捞出的锚点 href；
    // 上游归因链、非白名单域、聚合站详情页在 affiliate.ts 里统一剔除，不动 pickShopLink 优先级。
    // 写库沿用 stripTrackingParams 归一化：同 raw_url 原地 UPDATE，绝不插第二行。
    await convertAndStoreAffiliateLinks({
      postId: id,
      content,
      // autolink 兜底挂链要按标题判断价格模式/黑名单/关键词（见 src/lib/autolink.ts）
      title,
      budgetMs: INGEST_AFFILIATE_BUDGET_MS,
      extraUrls: [
        ...(item.affiliateUrls ?? []),
        // RSS 的 description 可能还是原始 HTML；导入接口已经 stripTags，这里自然返回空
        ...extractAnchorHrefs(item.description ?? ""),
        item.url,
        sourceUrl,
      ],
      // 只有来源页同源的 /link/<id> 才会被跟随解析成京东商品页；
      // 正文里任意第三方链接不会触发额外请求。
      sourceUrls: [item.url, sourceUrl],
    });

    recentCandidates.unshift(
      prepareCjx8Candidate({
        id,
        title,
        price: item.price ?? null,
        source_url: item.url || sourceUrl,
      })
    );
    recentIds.add(id);
    added++;
    ids.push(id);

    const post = await getPost(id);
    if (post) {
      // cjx8 数据保护（2026-12-31）：SSE 是机读实时出口，cjx8 官方接口源帖不进事件流；
      // 入库/页面/推送照常，只是不再向 /api/feed/stream 批量广播。
      if (!isCjx8SourceUrl(item.url) && !isCjx8SourceUrl(sourceUrl)) {
        publish({
          id: post.id,
          channel_slug: post.channel_slug,
          channel_name: post.channel_name,
          channel_prefix: post.channel_prefix,
          channel_color: post.channel_color,
          title: post.title,
          content: post.content,
          platform: post.platform,
          price: post.price,
          hot: post.hot,
          published_at: post.published_at,
          comment_count: post.comment_count,
          monetizable: post.monetizable,
        });
      }
      if (input.push !== false && !suppressPush) {
        try {
          const res = await dispatchPost(post);
          pushed += res.sent;
        } catch (err) {
          // 推送失败不影响入库，但要可观测：不再静默吞掉异常
          console.warn(
            JSON.stringify({
              event: "push_dispatch_failed",
              postId: post.id,
              reason: err instanceof Error ? err.message.slice(0, 160) : "unknown",
            })
          );
        }
      }
    }
  }

  return { added, skipped, pushed, ids };
}

/** 带互斥锁的采集入口：调度器与手动触发不会同时抓同一个源 */
export async function runSource(sourceId: number): Promise<IngestResult> {
  const release = tryLock(`source-${sourceId}`);
  if (!release) {
    return {
      sourceId,
      sourceName: `#${sourceId}`,
      fetched: 0,
      added: 0,
      skipped: 0,
      error: "已有采集任务在执行，本次跳过",
      pushed: 0,
      busy: true,
    };
  }
  try {
    return await runSourceUnlocked(sourceId);
  } finally {
    release();
  }
}

async function runSourceUnlocked(sourceId: number): Promise<IngestResult> {
  const startedAt = stamp();
  const source = await getSource(sourceId);
  if (!source) {
    return {
      sourceId,
      sourceName: `#${sourceId}`,
      fetched: 0,
      added: 0,
      skipped: 0,
      error: "采集源不存在",
      pushed: 0,
    };
  }

  let items: RawItem[] = [];
  let error = "";
  try {
    // 把已入库的 URL 和标题传给抓取器：翻页时这些条目不占「每作者 N 条」的配额，
    // 否则配额永远被第一页的老帖吃光，深页里的博主一个都进不来。
    // 标题集合拦「换 URL 重发」的置顶/bump 帖（论坛源跳过率 71-94% 的主因）
    const knownUrls = await getSourcePostUrls(source.name);
    const knownTitles = new Set(
      (await getSourcePostTitles(source.name)).map((t) => t.replace(/\s+/g, "").toLowerCase())
    );
    items = await fetchSource(source, { knownUrls, knownTitles });
  } catch (err) {
    error = (err as Error).message || "抓取失败";
  }

  // 入库异常必须自己兜住：抛出去会让 recordSourceRun 不执行（该源永远停在旧 last_run_at），
  // 并顺着 runActiveSources 的串行循环把后面所有源一起带走。
  let batch: Awaited<ReturnType<typeof ingestItems>> = {
    added: 0,
    skipped: 0,
    pushed: 0,
    ids: [],
  };
  try {
    batch = await ingestItems({
      sourceId: source.id,
      sourceName: source.name,
      sourceUrl: source.url,
      channelId: source.channel_id,
      platform: source.platform,
      items,
    });
  } catch (err) {
    error = error || (err as Error).message || "入库失败";
  }

  const finishedAt = stamp();
  await recordSourceRun({
    sourceId: source.id,
    startedAt,
    finishedAt,
    fetched: items.length,
    added: batch.added,
    skipped: batch.skipped,
    error,
    ok: !error,
  });

  await flushNow();

  return {
    sourceId: source.id,
    sourceName: source.name,
    fetched: items.length,
    added: batch.added,
    skipped: batch.skipped,
    error,
    pushed: batch.pushed,
  };
}

export async function runActiveSources(
  opts: {
    /** 只跑 URL 含该子串的源（例如 cjx8.com 的分钟级快通道） */
    urlIncludes?: string;
    /** 跳过 URL 含该子串的源（主通道排除快通道负责的源，避免重复抓） */
    excludeUrlIncludes?: string;
    /**
     * 只跑已到期的源（按最近运行间隔判定；openapi 快通道始终到期、空/非法 last_run_at 视为到期，
     * 按超期倍率降序）。未传时保持原有「所有启用的源按 id 顺序」语义不变。
     */
    dueOnly?: boolean;
  } = {}
): Promise<IngestResult[]> {
  const allSources = await getSources();
  const sources = opts.dueOnly
    ? selectDueSources(allSources, Date.now(), {
        urlIncludes: opts.urlIncludes,
        excludeUrlIncludes: opts.excludeUrlIncludes,
        respectInterval: true,
      })
    : allSources.filter((s) => {
        if (!s.is_active) return false;
        const url = String(s.url ?? "");
        if (opts.urlIncludes && !url.includes(opts.urlIncludes)) return false;
        if (opts.excludeUrlIncludes && url.includes(opts.excludeUrlIncludes)) return false;
        return true;
      });
  const results: IngestResult[] = [];
  for (const source of sources) {
    // 单源异常不能拖垮整批：快通道 7 个源、主通道 9 个源串行，一个 throw 会让后面全跳过
    try {
      results.push(await runSource(source.id));
    } catch (err) {
      results.push({
        sourceId: source.id,
        sourceName: source.name,
        fetched: 0,
        added: 0,
        skipped: 0,
        error: (err as Error).message || "采集异常",
        pushed: 0,
      });
    }
  }
  return results;
}
