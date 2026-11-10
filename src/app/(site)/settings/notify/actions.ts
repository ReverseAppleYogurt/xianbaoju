"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import {
  addPushRule,
  deletePushRule,
  findPushRule,
  getChannelBySlug,
  getPushRules,
  togglePushRule,
} from "@/lib/queries";
import { isPushRuleKind, normalizeKeyword } from "@/lib/push-rules";
import { currentUser } from "@/lib/user-auth";
import { rateLimit } from "@/lib/ratelimit";

const MAX_RULES = 20;

function text(formData: FormData, name: string): string {
  const value = formData.get(name);
  return typeof value === "string" ? value : "";
}

/** 空串 = 不限价；非法/负数同样按不限价处理，不让表单把错误值写进库 */
function parseMinPrice(raw: string): number | null {
  if (!raw.trim()) return null;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) return null;
  return Math.min(Math.round(value * 100) / 100, 1_000_000);
}

export async function addPushRuleAction(formData: FormData) {
  const user = await currentUser();
  if (!user) redirect("/login?next=/settings/notify");

  const kind = text(formData, "kind");
  if (!isPushRuleKind(kind)) redirect("/settings/notify?error=kind");

  // 规则是登录态资源，按用户限流；单用户上限 20 条，避免把设置页当批量写入接口
  if (!rateLimit(`push-rule:${user.id}`, 30, 60 * 60_000).ok) {
    redirect("/settings/notify?error=rate");
  }
  const existing = await getPushRules(user.id);
  if (existing.length >= MAX_RULES) redirect("/settings/notify?error=limit");

  let value = "";
  if (kind === "channel") {
    const channel = await getChannelBySlug(text(formData, "value").trim());
    if (!channel) redirect("/settings/notify?error=channel");
    value = channel.slug;
  } else if (kind === "keyword") {
    value = normalizeKeyword(text(formData, "value"));
    if (!value) redirect("/settings/notify?error=keyword");
  }

  await addPushRule({
    userId: user.id,
    kind,
    value,
    minPrice: parseMinPrice(text(formData, "minPrice")),
  });
  revalidatePath("/settings/notify");
  redirect("/settings/notify?ok=add");
}

export async function deletePushRuleAction(formData: FormData) {
  const user = await currentUser();
  if (!user) redirect("/login?next=/settings/notify");
  const id = Number(formData.get("id"));
  if (!Number.isInteger(id) || id <= 0) return;
  await deletePushRule(user.id, id);
  revalidatePath("/settings/notify");
}

export async function togglePushRuleAction(formData: FormData) {
  const user = await currentUser();
  if (!user) redirect("/login?next=/settings/notify");
  const id = Number(formData.get("id"));
  if (!Number.isInteger(id) || id <= 0) return;
  await togglePushRule(user.id, id, text(formData, "enabled") === "1");
  revalidatePath("/settings/notify");
}

/**
 * 频道页的一键订阅/取消。
 *
 * 未登录先带去登录；next 指回频道页，登录后可以一键回来再点。
 * 命中取消时用 unsub=1、订阅成功用 sub=1，方便频道页给一句反馈。
 */
export async function toggleChannelSubscribeAction(formData: FormData) {
  const slug = text(formData, "slug").trim();
  const user = await currentUser();
  if (!user) redirect(`/login?next=${encodeURIComponent(`/c/${slug}`)}`);

  const channel = await getChannelBySlug(slug);
  if (!channel) redirect("/");

  const rule = await findPushRule(user.id, "channel", channel.slug);
  if (rule) {
    await deletePushRule(user.id, rule.id);
    revalidatePath(`/c/${channel.slug}`);
    redirect(`/c/${channel.slug}?unsub=1`);
  }

  if (!rateLimit(`push-rule:${user.id}`, 30, 60 * 60_000).ok) {
    redirect(`/c/${channel.slug}?sub=rate`);
  }
  const rules = await getPushRules(user.id);
  if (rules.length >= MAX_RULES) redirect(`/c/${channel.slug}?sub=limit`);

  await addPushRule({ userId: user.id, kind: "channel", value: channel.slug, minPrice: null });
  revalidatePath(`/c/${channel.slug}`);
  redirect(`/c/${channel.slug}?sub=1`);
}
