/**
 * 全自审执行器：扫描 draft → 判定 → 在事务内原子写「状态变更 + 审计日志」。
 *
 * 安全闸（fail-closed，默认不执行任何写）：
 * - AUTO_REVIEW_ENABLED=1 才运行；否则直接返回 disabled。
 * - AUTO_REVIEW_MODE=enforce 才真正改状态；默认 shadow 只记日志不动作。
 * - 无 AI_API_KEY 时不注入 AI，判定 engine 如实写 rule，不做任何 fetch。
 *
 * 原子性：状态变更与日志写入放在同一个 better-sqlite3 事务里，
 * 杜绝「删了但没日志」或「日志说删了但没删」的不一致窗口。
 */
import { applyAutoReviewAtomic } from "./db";
import { judgePost, type AiJudge, type ReviewVerdict } from "./auto-review.ts";
import { getPostStatusForReview, listAdminPosts, listRecentAutoReviewedIds } from "./queries";
import { stamp } from "./format";

const AI_TIMEOUT_MS = 8_000;

export type AutoReviewConfig = {
  enabled: boolean;
  mode: "shadow" | "enforce";
  limit: number;
  aiEnabled: boolean;
};

export function autoReviewConfig(): AutoReviewConfig {
  const mode = process.env.AUTO_REVIEW_MODE === "enforce" ? "enforce" : "shadow";
  const limitRaw = Number(process.env.AUTO_REVIEW_LIMIT || 30);
  return {
    enabled: process.env.AUTO_REVIEW_ENABLED === "1",
    mode,
    limit: Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 200) : 30,
    aiEnabled: Boolean((process.env.AI_API_KEY ?? "").trim()),
  };
}

/** 仅当配置了 AI_API_KEY 时构造 judge；无 Key 返回 undefined，判定引擎走纯规则。 */
function buildAiJudge(): AiJudge | undefined {
  const key = (process.env.AI_API_KEY ?? "").trim();
  if (!key) return undefined;
  const base = (process.env.AI_BASE_URL || "https://api.deepseek.com/v1").replace(/\/$/, "");
  const model = process.env.AI_MODEL || "deepseek-chat";
  return async ({ title, content, platform }) => {
    const res = await fetch(`${base}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model,
        temperature: 0,
        max_tokens: 16,
        messages: [
          {
            role: "system",
            content:
              "你是中文优惠线报审核员。判断这条线报是否值得对外发布。只输出一个词：approve（真实明确的优惠好价）、delete（垃圾/违规/抽奖/诈骗/无意义）、keep（信息不足不确定）。不要输出其它任何内容。",
          },
          {
            role: "user",
            content: `平台：${platform}\n标题：${title}\n正文：${content.slice(0, 600)}`,
          },
        ],
      }),
      signal: AbortSignal.timeout(AI_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`AI HTTP ${res.status}`);
    const data = (await res.json()) as { choices?: { message?: { content?: string } }[] };
    const text = String(data.choices?.[0]?.message?.content ?? "")
      .trim()
      .toLowerCase();
    if (text.startsWith("approve")) return "approve";
    if (text.startsWith("delete")) return "delete";
    return "keep";
  };
}

export type AutoReviewRunResult = {
  enabled: boolean;
  mode: "shadow" | "enforce";
  engine: "rule" | "rule+ai";
  scanned: number;
  approved: number;
  deleted: number;
  kept: number;
  skipped: number;
};

/**
 * 跑一轮自动审核。可重复调用（幂等）：只处理当前仍为 draft 的帖子。
 * @param force 忽略 AUTO_REVIEW_ENABLED（仅供后台手动「预演」用，仍遵守 mode 的 shadow/enforce）
 */
export async function runAutoReviewOnce(force = false): Promise<AutoReviewRunResult> {
  const cfg = autoReviewConfig();
  const base: AutoReviewRunResult = {
    enabled: cfg.enabled,
    mode: cfg.mode,
    engine: cfg.aiEnabled ? "rule+ai" : "rule",
    scanned: 0,
    approved: 0,
    deleted: 0,
    kept: 0,
    skipped: 0,
  };
  if (!cfg.enabled && !force) return base;

  // 多取一些候选再过滤冷却，避免一批 keep 草稿长期霸占 limit 名额造成「草稿饥饿」
  const cooldownMinutes = 720; // 12 小时内已判定（含 shadow/keep）的帖子跳过，杜绝重复烧 AI / 重复写日志
  const [pool, cooled] = await Promise.all([
    listAdminPosts("draft", Math.min(cfg.limit * 4, 200)),
    listRecentAutoReviewedIds(cooldownMinutes, 500),
  ]);
  const drafts = pool.filter((p) => !cooled.has(p.id)).slice(0, cfg.limit);
  const ai = cfg.aiEnabled ? buildAiJudge() : undefined;

  for (const p of drafts) {
    // 并发保护：判定期间可能已被人工处理，写事务前再确认一次仍是 draft
    const currentStatus = await getPostStatusForReview(p.id);
    if (currentStatus !== "draft") {
      base.skipped++;
      continue;
    }

    let verdict: ReviewVerdict;
    try {
      verdict = await judgePost(p, { ai });
    } catch {
      base.skipped++;
      continue;
    }
    base.scanned++;

    const apply = cfg.mode === "enforce" && verdict.action !== "keep";

    // 原子：状态变更 + 审计日志同一事务；applied 由真实 UPDATE 影响行数决定（并发安全）
    const applied = await applyAutoReviewAtomic({
      postId: p.id,
      nextStatus: apply ? (verdict.action === "approve" ? "published" : "trash") : undefined,
      log: {
        postTitle: p.title,
        postContent: p.content,
        postSourceUrl: p.source_url,
        action: verdict.action,
        reasons: JSON.stringify(verdict.reasons),
        mode: cfg.mode,
        engine: verdict.engine,
        signal: JSON.stringify(verdict.signal),
        createdAt: stamp(),
      },
    });

    // 并发下人工已处理该帖时 applied=0：不计入成功、不发 SSE，避免日志与动作不符
    if (!applied && apply) {
      base.skipped++;
      continue;
    }

    if (applied && verdict.action === "approve") {
      // 通过走发布 SSE：与 actions.ts 的 announce 同一口径（trash/keep 不推送）
      const { publish } = await import("./bus");
      const { getPost } = await import("./queries");
      const post = await getPost(p.id);
      if (post) {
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
        });
      }
    }

    if (verdict.action === "approve") base.approved++;
    else if (verdict.action === "delete") base.deleted++;
    else base.kept++;
  }

  return base;
}
