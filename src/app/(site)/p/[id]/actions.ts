"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { addComment, commentExistsRecent, toggleFavorite } from "@/lib/queries";
import { currentUser } from "@/lib/user-auth";
import { rateLimit } from "@/lib/ratelimit";
import { clientIp } from "@/lib/req";

export async function toggleFavoriteAction(formData: FormData) {
  const postId = Number(formData.get("postId"));
  if (!postId) return;
  const user = await currentUser();
  if (!user) redirect(`/login?next=/p/${postId}`);
  await toggleFavorite(user.id, postId);
  revalidatePath(`/p/${postId}`);
  revalidatePath("/favorites");
}

export async function addCommentAction(formData: FormData) {
  const postId = Number(formData.get("postId"));
  const author =
    String(formData.get("author") ?? "")
      .trim()
      .slice(0, 20) || "匿名";
  const raw = String(formData.get("content") ?? "").trim();

  if (!postId || !raw) return;

  const ip = await clientIp();
  // 未配 TRUST_PROXY 时 per-IP 桶会变成全站 6 条/5 分钟：跳过 per-IP，只留全站兜底。
  const perIpOk = ip === "local" || rateLimit(`comment:${ip}`, 6, 5 * 60_000).ok;
  if (!perIpOk || !rateLimit("comment:__global", 120, 5 * 60_000).ok) return;

  // 反垃圾：不带外链、不超过 200 字、10 分钟内不许重复
  const content = raw
    .replace(/https?:\/\/\S+/gi, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
  if (!content) return;
  if (await commentExistsRecent(postId, content, 10)) return;

  await addComment(postId, author, content);
  revalidatePath(`/p/${postId}`);
}
