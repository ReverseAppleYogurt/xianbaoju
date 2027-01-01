"use server";

import { randomUUID } from "node:crypto";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { addCommentIfNotRecentWithId, toggleFavorite } from "@/lib/queries";
import { currentUser } from "@/lib/user-auth";
import { rateLimit } from "@/lib/ratelimit";
import { clientIp } from "@/lib/req";
import { one } from "@/lib/db";
import { requireHumanVerification } from "@/lib/human-guard";
import { findContentProblem, findNameProblem } from "@/lib/content-guard";
import { COMMENT_SITE_MAX_CONTENT, prepareSiteComment } from "@/lib/comment-links";
import {
  COMMENT_AFFILIATE_BUDGET_MS,
  convertPendingCommentLinks,
  storeCommentLinkCandidates,
} from "@/lib/comment-link-store";
import type { CommentFormState } from "@/lib/types";

type Fields = NonNullable<CommentFormState["fields"]>;

/** 每次失败都给验证码一个新 key：同名错误连续出现时必须强制换图 */
function fail(error: string, fields: Fields): CommentFormState {
  return { error, fields, captchaNonce: randomUUID() };
}

export async function toggleFavoriteAction(formData: FormData) {
  const postId = Number(formData.get("postId"));
  if (!Number.isInteger(postId) || postId <= 0) return;
  const user = await currentUser();
  if (!user) redirect(`/login?next=/p/${postId}`);
  // postId 来自客户端隐藏字段：写收藏前必须确认帖子存在且已发布，避免孤立收藏行与收藏数虚高
  const post = await one<{ id: number }>(
    `SELECT id FROM posts WHERE id = ? AND status = 'published' LIMIT 1`,
    [postId]
  );
  if (!post) return;
  await toggleFavorite(user.id, postId);
  revalidatePath(`/p/${postId}`);
  revalidatePath("/favorites");
}

/** useActionState 版：每个失败分支都给用户一句可见的原因，不再静默 return */
export async function addCommentAction(
  _prev: CommentFormState,
  formData: FormData
): Promise<CommentFormState> {
  void _prev;
  const postId = Number(formData.get("postId"));
  const author =
    String(formData.get("author") ?? "")
      .trim()
      .slice(0, 20) || "匿名";
  const raw = String(formData.get("content") ?? "").trim();

  const fields = { author, content: raw };
  if (!postId) return fail("参数错误，请刷新页面后重试。", fields);
  if (!raw) return fail("请输入评论内容。", fields);

  // postId 来自客户端隐藏字段，必须校验帖子存在且已发布，否则可向任意 id 写孤儿评论
  const post = await one<{ id: number }>(
    `SELECT id FROM posts WHERE id = ? AND status = 'published' LIMIT 1`,
    [postId]
  );
  if (!post) return fail("线报不存在或已下线。", fields);

  const ip = await clientIp();
  // 未配 TRUST_PROXY 时 per-IP 桶会变成全站 6 条/5 分钟：跳过 per-IP，只留全站兜底。
  const perIpOk = ip === "local" || rateLimit(`comment:${ip}`, 6, 5 * 60_000).ok;
  if (!perIpOk || !rateLimit("comment:__global", 120, 5 * 60_000).ok) {
    return fail("评论太频繁，请 5 分钟后再试。", fields);
  }

  // L2 人机验证：zh_hv 有效期内免挑战，否则必须过一次性图形验证码。
  // 退避 subject 只能是服务端可信的登录用户 id：author 是用户可填昵称（默认「匿名」），
  // 拿它当 subject 会让攻击者用相同昵称连续失败，把全体匿名/同昵称评论者打进 60s~1h 冷却。
  // 匿名访客传 undefined：subject 摘要为 ""，不建 subject 桶，仅按 IP 桶退避；
  // 无 IP 的 local 模式下 subject 桶 key 为空 → 退避恒放行（仅剩验证码本身兜底）。
  const user = await currentUser();
  const human = await requireHumanVerification(formData, ip, user?.id);
  if (!human.ok) return fail(human.error, fields);

  // 反垃圾：评论必须带非链接文字（纯链接拒绝）、不超过 200 字、10 分钟内不许重复；
  // 评论里的 URL 原位替换为 `[链接]` 占位落库，随后写入 comment_links 并转链（失败只降级）。
  const prepared = prepareSiteComment(raw);
  const content = prepared.text.slice(0, COMMENT_SITE_MAX_CONTENT);
  if (!content) return fail("评论内容不能只有链接，请补充文字。", fields);
  const authorProblem = findNameProblem(author);
  if (authorProblem) return fail(authorProblem, fields);
  const contentProblem = findContentProblem(content);
  if (contentProblem) return fail(contentProblem, fields);
  // 去重检查与写入必须在同一同步事务里（CON-01）：先查后写之间有 await，并发两次会各插一行
  const saved = await addCommentIfNotRecentWithId(postId, author, prepared.content, 10);
  if (!saved.ok) {
    return fail("10 分钟内已发表过相同评论。", fields);
  }
  if (saved.id && prepared.urls.length) {
    try {
      await storeCommentLinkCandidates(saved.id, postId, prepared.urls);
      await convertPendingCommentLinks({
        postId,
        commentIds: [saved.id],
        budgetMs: COMMENT_AFFILIATE_BUDGET_MS,
      });
    } catch {
      /* 评论已落库，转链失败只降级为未转链占位 */
    }
  }
  revalidatePath(`/p/${postId}`);
  return { ok: true };
}
