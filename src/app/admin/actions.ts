"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { signIn, signOut } from "@/lib/auth";
import { requireAdmin } from "@/lib/guard";
import { publish, type FeedEvent } from "@/lib/bus";
import { publishDemoPost } from "@/lib/demo";
import { PURGE_DEMO_SQL } from "@/lib/demo-purge";
import { one, run } from "@/lib/db";
import { rateLimit } from "@/lib/ratelimit";
import { clientIp } from "@/lib/req";
import {
  createAd,
  createChannel,
  createPost,
  createPushChannel,
  createSource,
  deleteComment,
  deletePost,
  deletePushChannel,
  getChannelBySlug,
  getPost,
  getPushChannels,
  setCommentStatus,
  setPostStatus,
  toggleAd,
  toggleChannel,
  togglePin,
  togglePushChannel,
  toggleSource,
} from "@/lib/queries";
import { runActiveSources, runSource } from "@/lib/ingest";
import { testChannel } from "@/lib/push";
import { checkLinks } from "@/lib/linkcheck";

function refreshAll() {
  revalidatePath("/");
  revalidatePath("/admin");
  revalidatePath("/rank/1h");
}

/** SQLite 唯一约束冲突 → 回表单页提示 duplicate，其余按 invalid 处理 */
function isUniqueError(err: unknown): boolean {
  return err instanceof Error && /UNIQUE constraint failed/i.test(err.message);
}

function errorSuffix(err: unknown): string {
  return isUniqueError(err) ? "duplicate" : "invalid";
}

async function announce(id: number) {
  const post = await getPost(id);
  if (!post) return;
  const event: FeedEvent = {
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
  };
  publish(event);
}

export async function loginAction(formData: FormData) {
  const ip = await clientIp();
  // 未配 TRUST_PROXY 时所有人共用 "local"，per-IP 桶会变成全站 8 次/10 分钟；
  // 此时跳过它，后台口令本身仍有长度/恒定时间比较保护。
  if (ip !== "local" && !rateLimit(`admin-login:${ip}`, 8, 10 * 60_000).ok) {
    redirect("/admin/login?error=rate");
  }
  const ok = await signIn(String(formData.get("password") ?? ""));
  if (!ok) redirect("/admin/login?error=1");
  redirect("/admin");
}

/** 清理演示数据，准备上线（与启动期一次性迁移共用同一组语句，避免两处口径漂移） */
export async function purgeDemoAction() {
  await requireAdmin();
  for (const sql of PURGE_DEMO_SQL) await run(sql);
  await run(`INSERT OR REPLACE INTO channels_meta (k, v) VALUES ('demo_purged', '1')`);
  refreshAll();
  revalidatePath("/admin/sources");
}

export async function logoutAction() {
  await signOut();
  redirect("/admin/login");
}

export async function approveAction(id: number) {
  await requireAdmin();
  await setPostStatus(id, "published");
  await announce(id);
  refreshAll();
}

export async function rejectAction(id: number) {
  await requireAdmin();
  await setPostStatus(id, "draft");
  refreshAll();
}

export async function pinAction(id: number, pinned: boolean) {
  await requireAdmin();
  await togglePin(id, pinned);
  refreshAll();
}

export async function removeAction(id: number) {
  await requireAdmin();
  await deletePost(id);
  refreshAll();
}

export async function createPostAction(formData: FormData) {
  await requireAdmin();
  const channelId = Number(formData.get("channelId"));
  const title = String(formData.get("title") ?? "").trim();
  const content = String(formData.get("content") ?? "").trim();
  const platform = String(formData.get("platform") ?? "").trim();
  const priceRaw = String(formData.get("price") ?? "").trim();
  const linkUrl = String(formData.get("linkUrl") ?? "").trim();
  const status = String(formData.get("status") ?? "draft");

  if (!channelId || !title) return;

  const id = await createPost({
    channelId,
    title,
    content: content || title,
    platform,
    price: priceRaw ? Number(priceRaw) : null,
    status: status === "published" ? "published" : "draft",
    linkUrl: linkUrl || undefined,
  });

  if (status === "published") await announce(id);
  refreshAll();
}

export async function publishDemoAction() {
  await requireAdmin();
  await publishDemoPost();
  refreshAll();
}

export async function createChannelAction(formData: FormData) {
  await requireAdmin();
  const slug = String(formData.get("slug") ?? "")
    .trim()
    .toLowerCase();
  const name = String(formData.get("name") ?? "").trim();
  const prefix = String(formData.get("prefix") ?? "")
    .trim()
    .slice(0, 1);
  const color = String(formData.get("color") ?? "#1677ff").trim();
  const grp = String(formData.get("grp") ?? "其他线报").trim();

  if (!slug || !name || !prefix) redirect("/admin/channels?error=invalid");
  if (await getChannelBySlug(slug)) redirect("/admin/channels?error=duplicate");
  const nameTaken = await one<{ taken: number }>(
    `SELECT 1 AS taken FROM channels WHERE name = ? LIMIT 1`,
    [name]
  );
  if (nameTaken) redirect("/admin/channels?error=duplicate");
  try {
    await createChannel({ slug, name, prefix, color, grp });
  } catch (err) {
    redirect(`/admin/channels?error=${errorSuffix(err)}`);
  }
  revalidatePath("/admin/channels");
  revalidatePath("/nav");
  revalidatePath("/");
}

export async function toggleChannelAction(id: number, active: boolean) {
  await requireAdmin();
  await toggleChannel(id, active);
  revalidatePath("/admin/channels");
  revalidatePath("/nav");
  revalidatePath("/");
}

/* ---------------- 评论 ---------------- */

export async function approveCommentAction(id: number) {
  await requireAdmin();
  await setCommentStatus(id, "published");
  revalidatePath("/admin/comments");
}

export async function hideCommentAction(id: number) {
  await requireAdmin();
  await setCommentStatus(id, "spam");
  revalidatePath("/admin/comments");
}

export async function deleteCommentAction(id: number) {
  await requireAdmin();
  await deleteComment(id);
  revalidatePath("/admin/comments");
}

/* ---------------- 采集源 ---------------- */

export async function runSourceAction(id: number) {
  await requireAdmin();
  await runSource(id);
  revalidatePath("/admin/sources");
  revalidatePath("/");
}

export async function checkLinksAction() {
  await requireAdmin();
  await checkLinks(25);
  revalidatePath("/admin/sources");
}

export async function runAllSourcesAction() {
  await requireAdmin();
  await runActiveSources();
  revalidatePath("/admin/sources");
  revalidatePath("/");
}

export async function addSourceAction(formData: FormData) {
  await requireAdmin();
  const name = String(formData.get("name") ?? "").trim();
  const type = String(formData.get("type") ?? "demo");
  const channelId = Number(formData.get("channelId"));
  const url = String(formData.get("url") ?? "").trim();
  const platform = String(formData.get("platform") ?? "").trim();
  const intervalMin = Number(formData.get("intervalMin") ?? 30);
  const config = String(formData.get("config") ?? "").trim() || "{}";

  if (
    !name ||
    !Number.isFinite(channelId) ||
    channelId <= 0 ||
    !Number.isFinite(intervalMin) ||
    intervalMin <= 0
  ) {
    redirect("/admin/sources?error=invalid");
  }
  try {
    JSON.parse(config);
  } catch {
    redirect("/admin/sources?error=invalid");
  }
  const nameTaken = await one<{ taken: number }>(
    `SELECT 1 AS taken FROM sources WHERE name = ? LIMIT 1`,
    [name]
  );
  if (nameTaken) redirect("/admin/sources?error=duplicate");
  try {
    await createSource({ name, type, channelId, url, config, platform, intervalMin });
  } catch (err) {
    redirect(`/admin/sources?error=${errorSuffix(err)}`);
  }
  revalidatePath("/admin/sources");
}

export async function toggleSourceAction(id: number, active: boolean) {
  await requireAdmin();
  await toggleSource(id, active);
  revalidatePath("/admin/sources");
}

/* ---------------- 推送 ---------------- */

export async function addPushChannelAction(formData: FormData) {
  await requireAdmin();
  const name = String(formData.get("name") ?? "").trim();
  const type = String(formData.get("type") ?? "bark");
  const config = String(formData.get("config") ?? "").trim() || "{}";

  if (!name) return;
  try {
    JSON.parse(config);
  } catch {
    return;
  }
  await createPushChannel({ name, type, config });
  revalidatePath("/admin/push");
}

export async function testPushAction(id: number) {
  await requireAdmin();
  const channel = (await getPushChannels()).find((c) => c.id === id);
  if (!channel) return;
  const result = await testChannel(channel);
  revalidatePath("/admin/push");
  redirect(`/admin/push?msg=${encodeURIComponent(result.message)}&ok=${result.ok ? 1 : 0}`);
}

export async function togglePushAction(id: number, enabled: boolean) {
  await requireAdmin();
  await togglePushChannel(id, enabled);
  revalidatePath("/admin/push");
}

export async function deletePushAction(id: number) {
  await requireAdmin();
  await deletePushChannel(id);
  revalidatePath("/admin/push");
}

/* ---------------- 广告位 ---------------- */

export async function addAdAction(formData: FormData) {
  await requireAdmin();
  const title = String(formData.get("title") ?? "").trim();
  const description = String(formData.get("description") ?? "").trim();
  const url = String(formData.get("url") ?? "").trim();
  const position = Number(formData.get("position") ?? 8);
  if (!title || !url || !Number.isFinite(position)) redirect("/admin/ads?error=invalid");
  try {
    await createAd({ title, description, url, position });
  } catch (err) {
    redirect(`/admin/ads?error=${errorSuffix(err)}`);
  }
  revalidatePath("/admin/ads");
  revalidatePath("/");
}

export async function toggleAdAction(id: number, active: boolean) {
  await requireAdmin();
  await toggleAd(id, active);
  revalidatePath("/admin/ads");
  revalidatePath("/");
}
