"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import {
  addPushRule,
  deletePushRule,
  findPushRule,
  getChannelBySlug,
  getPushRules,
  getPushSubscriptionOwner,
  togglePushRule,
  updatePushSubscriptionPreferences,
} from "@/lib/queries";
import { isPushRuleKind, normalizeKeyword } from "@/lib/push-rules";
import { findContentProblem } from "@/lib/content-guard";
import { normalizeMergeWindow, parseQuietWindow } from "@/lib/push-policy";
import { parsePostFilters, postFilterQuery } from "@/lib/post-filters";
import { invalidatePushRulesCache, isAllowedPushSubscriptionEndpoint } from "@/lib/push";
import { isSafeSlug } from "@/lib/safe-url";
import { currentUser } from "@/lib/user-auth";
import { rateLimit } from "@/lib/ratelimit";

const MAX_RULES = 20;
const MAX_PAGE = 200;

function text(formData: FormData, name: string): string {
  const value = formData.get(name);
  return typeof value === "string" ? value : "";
}

/** 空串 / 非法 / 小于一分钱都按「不限价」处理，避免四舍五入成 0 后误伤无价格帖 */
function parseMinPrice(raw: string): number | null {
  if (!raw.trim()) return null;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0.01) return null;
  return Math.min(Math.round(value * 100) / 100, 1_000_000);
}

/** 频道页回跳要保留分页；page 来自表单，必须校验成有界整数 */
function safePage(raw: string): number {
  const value = Number(raw);
  return Number.isInteger(value) && value > 1 && value <= MAX_PAGE ? value : 1;
}

function allowed(userId: number): boolean {
  return rateLimit(`push-rule:${userId}`, 30, 60 * 60_000).ok;
}

function pageSuffix(page: number): string {
  return page > 1 ? `&page=${page}` : "";
}

export async function addPushRuleAction(formData: FormData) {
  const user = await currentUser();
  if (!user) redirect("/login?next=/settings/notify");

  const kind = text(formData, "kind");
  if (!isPushRuleKind(kind)) redirect("/settings/notify?error=kind");
  if (!allowed(user.id)) redirect("/settings/notify?error=rate");

  let value = "";
  if (kind === "channel") {
    const channel = await getChannelBySlug(text(formData, "value").trim());
    if (!channel) redirect("/settings/notify?error=channel");
    value = channel.slug;
  } else if (kind === "keyword") {
    value = normalizeKeyword(text(formData, "value"));
    if (!value) redirect("/settings/notify?error=keyword");
    if (findContentProblem(value)) redirect("/settings/notify?error=content");
  }

  // 重复添加同一条走 upsert，不新增行数，因此不该被 20 条上限挡住
  const existing = await findPushRule(user.id, kind, value);
  if (!existing && (await getPushRules(user.id)).length >= MAX_RULES) {
    redirect("/settings/notify?error=limit");
  }

  await addPushRule({
    userId: user.id,
    kind,
    value,
    minPrice: parseMinPrice(text(formData, "minPrice")),
  });
  invalidatePushRulesCache();
  revalidatePath("/settings/notify");
  redirect("/settings/notify?ok=add");
}

export async function deletePushRuleAction(formData: FormData) {
  const user = await currentUser();
  if (!user) redirect("/login?next=/settings/notify");
  if (!allowed(user.id)) redirect("/settings/notify?error=rate");
  const id = Number(formData.get("id"));
  if (!Number.isInteger(id) || id <= 0) redirect("/settings/notify?error=id");
  await deletePushRule(user.id, id);
  invalidatePushRulesCache();
  revalidatePath("/settings/notify");
}

export async function togglePushRuleAction(formData: FormData) {
  const user = await currentUser();
  if (!user) redirect("/login?next=/settings/notify");
  if (!allowed(user.id)) redirect("/settings/notify?error=rate");
  const id = Number(formData.get("id"));
  if (!Number.isInteger(id) || id <= 0) redirect("/settings/notify?error=id");
  await togglePushRule(user.id, id, text(formData, "enabled") === "1");
  invalidatePushRulesCache();
  revalidatePath("/settings/notify");
}

/**
 * 频道页的一键订阅/取消。
 *
 * 未登录先带去登录（next 带原分页）；登录后需要用户再点一次，
 * 所以按钮在未登录时明确写成「登录后订阅本频道」，不假装已订阅。
 */
export async function toggleChannelSubscribeAction(formData: FormData) {
  const slug = text(formData, "slug").trim();
  const page = safePage(text(formData, "page"));
  // 订阅/取消是整页跳转：把当前筛选条件原样带回频道页，否则一点订阅就丢条件，
  // 且 page=N 会指向「未筛选列表」的第 N 页。
  const filters = parsePostFilters({
    category: text(formData, "category"),
    platform: text(formData, "platform"),
    minPrice: text(formData, "minPrice"),
    maxPrice: text(formData, "maxPrice"),
    dateFrom: text(formData, "dateFrom"),
    dateTo: text(formData, "dateTo"),
    coupon: text(formData, "coupon"),
    hideAds: text(formData, "hideAds"),
    showExpired: text(formData, "showExpired"),
    hideDuplicates: text(formData, "hideDuplicates"),
    sort: text(formData, "sort"),
  });
  const filterQuery = postFilterQuery(filters).replace(/^\?/, "&");
  const suffix = pageSuffix(page) + filterQuery;
  // slug 会拼进 redirect：先卡死字符集，防止 ?sub=1 之类的伪造提示
  if (!isSafeSlug(slug)) redirect("/");

  const user = await currentUser();
  if (!user) {
    const params = new URLSearchParams(postFilterQuery(filters).replace(/^\?/, ""));
    if (page > 1) params.set("page", String(page));
    const query = params.toString();
    const next = `/c/${slug}${query ? `?${query}` : ""}`;
    redirect(`/login?next=${encodeURIComponent(next)}`);
  }

  const channel = await getChannelBySlug(slug);
  if (!channel) redirect("/");

  const rule = await findPushRule(user.id, "channel", channel.slug);
  if (rule) {
    await deletePushRule(user.id, rule.id);
    invalidatePushRulesCache();
    revalidatePath(`/c/${channel.slug}`);
    redirect(`/c/${channel.slug}?unsub=1${suffix}`);
  } else {
    if (!allowed(user.id)) redirect(`/c/${channel.slug}?sub=rate${suffix}`);
    if ((await getPushRules(user.id)).length >= MAX_RULES) {
      redirect(`/c/${channel.slug}?sub=limit${suffix}`);
    }
    await addPushRule({ userId: user.id, kind: "channel", value: channel.slug, minPrice: null });
    invalidatePushRulesCache();
    revalidatePath(`/c/${channel.slug}`);
    redirect(`/c/${channel.slug}?sub=1${suffix}`);
  }
}

/** 本设备浏览器订阅的免打扰时段与同类消息合并窗口（独立于用户级规则桶限流） */
export async function savePushPreferencesAction(formData: FormData) {
  const user = await currentUser();
  const endpoint = text(formData, "endpoint").trim();
  if (!isAllowedPushSubscriptionEndpoint(endpoint)) redirect("/settings/notify?error=pref");
  if (!rateLimit(`push-pref:${user?.id ?? endpoint}`, 20, 60 * 60_000).ok) {
    redirect("/settings/notify?error=rate");
  }

  const owner = await getPushSubscriptionOwner(endpoint);
  if (owner && owner.user_id > 0 && owner.user_id !== (user?.id ?? 0)) {
    redirect("/settings/notify?error=pref-owner");
  }

  const quietStart = text(formData, "quietStart").trim();
  const quietEnd = text(formData, "quietEnd").trim();
  if (Boolean(quietStart) !== Boolean(quietEnd)) redirect("/settings/notify?error=pref");
  if (quietStart && quietEnd && !parseQuietWindow(quietStart, quietEnd)) {
    redirect("/settings/notify?error=pref");
  }

  let mergeWindowSec: number;
  try {
    mergeWindowSec = normalizeMergeWindow(text(formData, "mergeWindowSec"));
  } catch {
    redirect("/settings/notify?error=pref");
  }

  // 不再忽略返回值：订阅记录不存在/不归属本人时 update 影响 0 行，必须报错而不是假装成功
  const updated = await updatePushSubscriptionPreferences({
    endpoint,
    userId: user?.id ?? 0,
    quietStart,
    quietEnd,
    mergeWindowSec,
  });
  if (!updated) redirect("/settings/notify?error=pref-missing");
  revalidatePath("/settings/notify");
  redirect("/settings/notify?ok=pref");
}
