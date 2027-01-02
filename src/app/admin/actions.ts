"use server";

import { revalidatePath } from "next/cache";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { signIn, signOut } from "@/lib/auth";
import { requireAdminAction } from "@/lib/guard";
import { publish, type FeedEvent } from "@/lib/bus";
import { publishDemoPost } from "@/lib/demo";
import { PURGE_DEMO_SQL } from "@/lib/demo-purge";
import { one, run } from "@/lib/db";
import { checkAdminLoginLimit } from "@/lib/login-limits";
import { clientIp } from "@/lib/req";
import { ipPrefix } from "@/lib/req-fingerprint";
import {
  createActivity,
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
  resolveFeedbackReport,
  setCommentStatus,
  setCommentsStatus,
  hideCommentsBySource,
  setPostStatus,
  toggleActivityActive,
  toggleActivityOfficial,
  toggleAd,
  toggleChannel,
  togglePin,
  togglePushChannel,
  toggleSource,
  getSourceHosts,
} from "@/lib/queries";
import { isAllowedUrl } from "@/lib/allowlist";
import { safeRedirectHosts } from "@/lib/redirect-hosts";
import { runActiveSources, runSource } from "@/lib/ingest";
import { assertPushChannelConfig, testChannel } from "@/lib/push";
import { checkLinks } from "@/lib/linkcheck";
import { isSafeColor, isSafeSlug, safeExternalHref } from "@/lib/safe-url";
import { findContentProblem, findNameProblem } from "@/lib/content-guard";
import {
  GEO_GATE_MAX_IPS,
  normalizeGeoGateIp,
  readGeoGateState,
  writeGeoGateState,
} from "@/lib/geo-gate";

function refreshAll() {
  revalidatePath("/");
  revalidatePath("/admin");
  revalidatePath("/rank/1h");
}

/** 采集源类型白名单：与 /admin/sources 页面选项保持一致，挡掉异常 type 落库 */
const ALLOWED_SOURCE_TYPES = new Set(["demo", "rss", "json", "html", "weibo"]);

/** 推送通道类型白名单：与 /admin/push 页面及 push.ts 分发实现保持一致 */
const ALLOWED_PUSH_TYPES = new Set(["bark", "ntfy", "dingtalk", "feishu", "wecom", "webpush"]);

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
    monetizable: post.monetizable,
  };
  publish(event);
}

export async function loginAction(formData: FormData) {
  const ip = await clientIp();
  // 全站桶无条件生效：默认部署未配 TRUST_PROXY 时 ip 恒为 "local"，
  // 旧写法在 ip === "local" 时整段跳过限流，单口令可被无限爆破。
  if (!checkAdminLoginLimit(ip)) {
    console.warn(JSON.stringify({ event: "admin_login_rate_limited", ip: ipPrefix(ip) }));
    redirect("/admin/login?error=rate");
  }
  const ok = await signIn(String(formData.get("password") ?? ""));
  if (!ok) {
    const h = await headers();
    console.warn(
      JSON.stringify({
        event: "admin_login_failed",
        ip: ipPrefix(ip),
        ua: (h.get("user-agent") ?? "").slice(0, 64),
      })
    );
    redirect("/admin/login?error=1");
  }
  redirect("/admin");
}

/** 清理演示数据，准备上线（与启动期一次性迁移共用同一组语句与幂等标记，避免两处口径漂移） */
export async function purgeDemoAction() {
  await requireAdminAction();
  // 与启动期 purgeDemoOnce 共用 channels_meta.demo_purged：命中标记直接安全返回，
  // 避免重复执行 PURGE_DEMO_SQL 误伤上线后产生的新数据。
  const purged = await one<{ v: string }>(
    `SELECT v FROM channels_meta WHERE k = 'demo_purged' LIMIT 1`
  );
  if (purged?.v === "1") {
    console.warn(JSON.stringify({ event: "admin_action", action: "purge_demo", skipped: true }));
    return;
  }
  for (const sql of PURGE_DEMO_SQL) await run(sql);
  await run(`INSERT OR REPLACE INTO channels_meta (k, v) VALUES ('demo_purged', '1')`);
  console.warn(JSON.stringify({ event: "admin_action", action: "purge_demo", skipped: false }));
  refreshAll();
  revalidatePath("/admin/sources");
}

export async function logoutAction() {
  await signOut();
  redirect("/admin/login");
}

export async function approveAction(id: number) {
  await requireAdminAction();
  await setPostStatus(id, "published", true);
  await announce(id);
  refreshAll();
}

export async function rejectAction(id: number) {
  await requireAdminAction();
  await setPostStatus(id, "draft", true);
  refreshAll();
}

/** 待审核批量操作：勾选多条后一次性通过或删除，逐条复用单条 action 的语义 */
export async function batchPostAction(formData: FormData) {
  await requireAdminAction();
  const op = String(formData.get("op") ?? "");
  const ids = formData
    .getAll("ids")
    .map((v) => Number(v))
    .filter((n) => Number.isInteger(n) && n > 0);
  if (!ids.length) return;
  if (op === "approve") {
    for (const id of ids) {
      await setPostStatus(id, "published", true);
      await announce(id);
    }
  } else if (op === "remove") {
    for (const id of ids) await deletePost(id);
  } else {
    return;
  }
  refreshAll();
}

/* ---------------- 自动审核 ---------------- */

/** 手动跑一轮全自审：默认走配置里的 mode（shadow 预演 / enforce 执行） */
export async function runAutoReviewAction() {
  await requireAdminAction();
  const { runAutoReviewOnce } = await import("@/lib/auto-review-runner");
  await runAutoReviewOnce(true);
  refreshAll();
  revalidatePath("/admin");
  revalidatePath("/admin/auto-review");
}

/** 恢复一条被自动删除（status=trash）的帖子；带 status 安全阀，绝不误改手动 draft */
export async function restoreTrashedAction(id: number) {
  await requireAdminAction();
  const { restoreTrashedPost, getPostStatusForReview } = await import("@/lib/queries");
  if ((await getPostStatusForReview(id)) !== "trash") return;
  await restoreTrashedPost(id);
  refreshAll();
  revalidatePath("/admin/auto-review");
}

/** 彻底删除回收站帖子：释放 fingerprint，避免同指纹重新采集被永久去重跳过 */
export async function purgeTrashedAction(id: number) {
  await requireAdminAction();
  const { getPostStatusForReview } = await import("@/lib/queries");
  if ((await getPostStatusForReview(id)) !== "trash") return;
  await deletePost(id, { releaseFingerprint: true });
  refreshAll();
  revalidatePath("/admin/auto-review");
}

export async function pinAction(id: number, pinned: boolean) {
  await requireAdminAction();
  await togglePin(id, pinned);
  refreshAll();
}

export async function removeAction(id: number) {
  await requireAdminAction();
  await deletePost(id);
  refreshAll();
}

/**
 * 用户举报线报失效后，运营在 /admin/feedback 一键撤下：
 * 双重校验（反馈 id 与 post_id 都在白名单、帖子仍是 published），只允许 published→trash，
 * 复用 setPostStatus 的 reviewed 语义避免启动期复检把人工成果打回。硬删仍走 removeAction。
 */
export async function resolveFeedbackAction(formData: FormData) {
  await requireAdminAction();
  const feedbackId = Number(formData.get("feedbackId"));
  const postId = Number(formData.get("postId"));
  if (!Number.isSafeInteger(feedbackId) || feedbackId <= 0) return;
  if (!Number.isSafeInteger(postId) || postId <= 0) return;
  if (!(await resolveFeedbackReport(feedbackId, postId))) return;

  refreshAll();
  revalidatePath("/admin/feedback");
  revalidatePath("/feedback");
}

export async function createPostAction(formData: FormData) {
  await requireAdminAction();
  const channelId = Number(formData.get("channelId"));
  const title = String(formData.get("title") ?? "").trim();
  const content = String(formData.get("content") ?? "").trim();
  const platform = String(formData.get("platform") ?? "").trim();
  const priceRaw = String(formData.get("price") ?? "").trim();
  const linkUrl = String(formData.get("linkUrl") ?? "").trim();
  const status = String(formData.get("status") ?? "draft");

  // 表单 maxLength/min 只是前端约束：Server Action 必须收口到整数频道、存在性与非负有限价格
  if (!Number.isSafeInteger(channelId) || channelId <= 0 || !title) return;
  const channel = await one<{ id: number }>(`SELECT id FROM channels WHERE id = ? LIMIT 1`, [
    channelId,
  ]);
  if (!channel) return;
  const price = priceRaw ? Number(priceRaw) : null;
  if (price !== null && (!Number.isFinite(price) || price < 0)) return;
  // 线报正文里「线报」是正常词，这里只做违法违规内容围栏，不套保留名规则。
  if (findContentProblem(title) || findContentProblem(content) || findContentProblem(platform)) {
    redirect("/admin?error=content");
  }
  // 归一化后入库；写入闸门与 /go 运行时闸门必须一致，否则合法外链会变成点击 403 的死链
  const href = safeExternalHref(linkUrl);
  if (linkUrl && !href) return;
  if (href && !isAllowedUrl(href, safeRedirectHosts(await getSourceHosts()))) return;

  const id = await createPost({
    channelId,
    title,
    content: content || title,
    platform,
    price,
    status: status === "published" ? "published" : "draft",
    linkUrl: href || undefined,
  });

  if (status === "published") await announce(id);
  refreshAll();
}

export async function publishDemoAction() {
  await requireAdminAction();
  await publishDemoPost();
  refreshAll();
}

export async function createChannelAction(formData: FormData) {
  await requireAdminAction();
  const slug = String(formData.get("slug") ?? "")
    .trim()
    .toLowerCase();
  const name = String(formData.get("name") ?? "").trim();
  const prefix = String(formData.get("prefix") ?? "")
    .trim()
    .slice(0, 1);
  const color = String(formData.get("color") ?? "#1677ff").trim();
  const grp = String(formData.get("grp") ?? "其他线报").trim();

  // slug 会进 URL / sitemap / RSS，color 会进内联样式；两者都在写入层卡格式
  if (!isSafeSlug(slug) || !name || !prefix || !isSafeColor(color)) {
    redirect("/admin/channels?error=invalid");
  }
  if (findNameProblem(name) || findContentProblem(grp)) {
    redirect("/admin/channels?error=content");
  }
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
  await requireAdminAction();
  await toggleChannel(id, active);
  revalidatePath("/admin/channels");
  revalidatePath("/nav");
  revalidatePath("/");
}

/* ---------------- 评论 ---------------- */

export async function approveCommentAction(id: number) {
  await requireAdminAction();
  await setCommentStatus(id, "published");
  revalidatePath("/admin/comments");
}

export async function hideCommentAction(id: number) {
  await requireAdminAction();
  await setCommentStatus(id, "spam");
  revalidatePath("/admin/comments");
}

export async function deleteCommentAction(id: number) {
  await requireAdminAction();
  await deleteComment(id);
  revalidatePath("/admin/comments");
}

/** 勾选多条后批量通过/隐藏（上游导入的评论量大，逐条点不现实） */
export async function batchCommentAction(formData: FormData) {
  await requireAdminAction();
  const op = String(formData.get("op") ?? "");
  const ids = formData
    .getAll("ids")
    .map((v) => Number(v))
    .filter((n) => Number.isInteger(n) && n > 0);
  const status = op === "approve" ? "published" : op === "hide" ? "spam" : "";
  if (!status || !ids.length) return;
  await setCommentsStatus(ids, status);
  revalidatePath("/admin/comments");
}

/** 按来源一键撤下（例如原站批量删评、或收到侵权投诉） */
export async function hideBySourceAction(formData: FormData) {
  await requireAdminAction();
  const source = String(formData.get("source") ?? "").trim();
  if (!source || source === "site") return;
  await hideCommentsBySource(source);
  revalidatePath("/admin/comments");
}

/* ---------------- 采集源 ---------------- */

export async function runSourceAction(id: number) {
  await requireAdminAction();
  await runSource(id);
  revalidatePath("/admin/sources");
  revalidatePath("/");
}

export async function checkLinksAction() {
  await requireAdminAction();
  await checkLinks(25);
  revalidatePath("/admin/sources");
}

export async function runAllSourcesAction() {
  await requireAdminAction();
  await runActiveSources();
  revalidatePath("/admin/sources");
  revalidatePath("/");
}

export async function addSourceAction(formData: FormData) {
  await requireAdminAction();
  const name = String(formData.get("name") ?? "").trim();
  const type = String(formData.get("type") ?? "demo");
  const channelId = Number(formData.get("channelId"));
  const url = String(formData.get("url") ?? "").trim();
  const platform = String(formData.get("platform") ?? "").trim();
  const intervalMin = Number(formData.get("intervalMin") ?? 30);
  const config = String(formData.get("config") ?? "").trim() || "{}";

  if (!ALLOWED_SOURCE_TYPES.has(type)) redirect("/admin/sources?error=invalid");
  // sources.url 会进入 /go 的动态跳转白名单，必须归一化后写入
  const sourceHref = safeExternalHref(url);
  if (url && !sourceHref) redirect("/admin/sources?error=invalid");
  if (
    !name ||
    !Number.isSafeInteger(channelId) ||
    channelId <= 0 ||
    !Number.isSafeInteger(intervalMin) ||
    intervalMin <= 0
  ) {
    redirect("/admin/sources?error=invalid");
  }
  // sources.platform 会随采集结果进入公开线报，必须和 createPostAction 同一内容围栏口径
  if (findNameProblem(name) || findContentProblem(platform)) {
    redirect("/admin/sources?error=content");
  }
  // config 必须是 JSON 对象：null / 数组 / 标量会让 fetchers 读取 cfg.limit 时崩溃
  let parsedConfig: unknown;
  try {
    parsedConfig = JSON.parse(config);
  } catch {
    redirect("/admin/sources?error=invalid");
  }
  if (!parsedConfig || typeof parsedConfig !== "object" || Array.isArray(parsedConfig)) {
    redirect("/admin/sources?error=invalid");
  }
  const nameTaken = await one<{ taken: number }>(
    `SELECT 1 AS taken FROM sources WHERE name = ? LIMIT 1`,
    [name]
  );
  if (nameTaken) redirect("/admin/sources?error=duplicate");
  try {
    await createSource({
      name,
      type,
      channelId,
      url: sourceHref ?? url,
      config,
      platform,
      intervalMin,
    });
  } catch (err) {
    redirect(`/admin/sources?error=${errorSuffix(err)}`);
  }
  revalidatePath("/admin/sources");
}

export async function toggleSourceAction(id: number, active: boolean) {
  await requireAdminAction();
  await toggleSource(id, active);
  revalidatePath("/admin/sources");
}

/* ---------------- 推送 ---------------- */

export async function addPushChannelAction(formData: FormData) {
  await requireAdminAction();
  const name = String(formData.get("name") ?? "").trim();
  const type = String(formData.get("type") ?? "bark");
  const config = String(formData.get("config") ?? "").trim() || "{}";

  if (!name) return;
  if (findNameProblem(name)) return;
  if (!ALLOWED_PUSH_TYPES.has(type)) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(config);
  } catch {
    return;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
  try {
    // 与 /api/push/test 同一口径：入库后再校验就晚了（采集时会真发请求）
    await assertPushChannelConfig(parsed as Record<string, unknown>, type);
  } catch {
    return;
  }
  await createPushChannel({ name, type, config });
  revalidatePath("/admin/push");
}

export async function testPushAction(id: number) {
  await requireAdminAction();
  const channel = (await getPushChannels()).find((c) => c.id === id);
  if (!channel) return;
  const result = await testChannel(channel);
  revalidatePath("/admin/push");
  redirect(`/admin/push?msg=${encodeURIComponent(result.message)}&ok=${result.ok ? 1 : 0}`);
}

export async function togglePushAction(id: number, enabled: boolean) {
  await requireAdminAction();
  await togglePushChannel(id, enabled);
  revalidatePath("/admin/push");
}

export async function deletePushAction(id: number) {
  await requireAdminAction();
  await deletePushChannel(id);
  revalidatePath("/admin/push");
}

/* ---------------- 广告位 ---------------- */

export async function addAdAction(formData: FormData) {
  await requireAdminAction();
  const title = String(formData.get("title") ?? "").trim();
  const description = String(formData.get("description") ?? "").trim();
  const url = String(formData.get("url") ?? "").trim();
  const position = Number(formData.get("position") ?? 8);
  // 推广位 URL 会被直接放进 <a href>：只填非空会让 javascript: / data: 混进页面
  const adHref = safeExternalHref(url);
  if (!title || !adHref || !Number.isInteger(position) || position < 1 || position > 50) {
    redirect("/admin/ads?error=invalid");
  }
  if (findNameProblem(title) || findContentProblem(description)) {
    redirect("/admin/ads?error=content");
  }
  try {
    await createAd({ title, description, url: adHref, position });
  } catch (err) {
    redirect(`/admin/ads?error=${errorSuffix(err)}`);
  }
  revalidatePath("/admin/ads");
  revalidatePath("/");
}

export async function toggleAdAction(id: number, active: boolean) {
  await requireAdminAction();
  await toggleAd(id, active);
  revalidatePath("/admin/ads");
  revalidatePath("/");
}

/* ---------------- 活动 ---------------- */

/** 活动时间统一存「YYYY-MM-DD HH:MM:SS」站点时区字符串，前端直接按字符串比较先后 */
const ACTIVITY_TIME_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;

export async function addActivityAction(formData: FormData) {
  await requireAdminAction();
  const key = String(formData.get("key") ?? "")
    .trim()
    .toLowerCase();
  const title = String(formData.get("title") ?? "").trim();
  const platform = String(formData.get("platform") ?? "").trim();
  const url = String(formData.get("url") ?? "").trim();
  const color = String(formData.get("color") ?? "#1677ff").trim() || "#1677ff";
  const startAt = String(formData.get("start_at") ?? "").trim();
  const endAt = String(formData.get("end_at") ?? "").trim();
  const content = String(formData.get("content") ?? "").trim();
  const code = String(formData.get("code") ?? "").trim();
  const official = formData.get("official") === "1" ? 1 : 0;

  if (!isSafeSlug(key) || !title) redirect("/admin/activities?error=invalid");
  // platform 与 code 均会在活动页公开渲染，必须与 title/content 同过内容围栏
  if (
    findContentProblem(title) ||
    findContentProblem(content) ||
    findContentProblem(platform) ||
    findContentProblem(code)
  ) {
    redirect("/admin/activities?error=invalid");
  }
  // 活动链接会被直接放进 <a href>：必须归一化为 http(s)，挡住 javascript:/data:
  const href = safeExternalHref(url);
  if (!href) redirect("/admin/activities?error=invalid");
  if (!isSafeColor(color)) redirect("/admin/activities?error=invalid");
  if (!ACTIVITY_TIME_RE.test(startAt) || !ACTIVITY_TIME_RE.test(endAt) || startAt >= endAt) {
    redirect("/admin/activities?error=invalid");
  }

  try {
    await createActivity({
      key,
      title,
      platform,
      url: href,
      color,
      start_at: startAt,
      end_at: endAt,
      content,
      code,
      official,
    });
  } catch (err) {
    redirect(`/admin/activities?error=${isUniqueError(err) ? "duplicate" : "invalid"}`);
  }
  revalidatePath("/admin/activities");
  revalidatePath("/huodong");
  redirect("/admin/activities");
}

export async function toggleActivityAction(id: number, active: boolean) {
  await requireAdminAction();
  await toggleActivityActive(id, active);
  revalidatePath("/admin/activities");
  revalidatePath("/huodong");
}

export async function toggleActivityOfficialAction(id: number, official: boolean) {
  await requireAdminAction();
  await toggleActivityOfficial(id, official);
  revalidatePath("/admin/activities");
  revalidatePath("/huodong");
}

/** 访问闸门总开关：enforce=国家屏蔽生效，bypass=临时放行海外 IP（≤5 秒生效） */
export async function setGeoGateModeAction(formData: FormData) {
  await requireAdminAction();
  const mode = String(formData.get("mode") ?? "");
  if (mode !== "enforce" && mode !== "bypass") redirect("/admin/geo-gate?error=invalid");
  try {
    const cur = await readGeoGateState();
    await writeGeoGateState({ ...cur, mode, note: `mode:${mode}` });
  } catch {
    redirect("/admin/geo-gate?error=write_failed");
  }
  revalidatePath("/admin/geo-gate");
  redirect("/admin/geo-gate?ok=mode");
}

/** 手动放行单个精确 IP，同步 nginx geo 与 fail2ban ignoreip */
export async function addGeoGateIpAction(formData: FormData) {
  await requireAdminAction();
  const ip = normalizeGeoGateIp(formData.get("ip"));
  if (!ip) redirect("/admin/geo-gate?error=invalid_ip");
  const cur = await readGeoGateState();
  if (cur.allowIps.length >= GEO_GATE_MAX_IPS && !cur.allowIps.includes(ip)) {
    redirect("/admin/geo-gate?error=limit");
  }
  if (!cur.allowIps.includes(ip)) {
    try {
      await writeGeoGateState({ ...cur, allowIps: [...cur.allowIps, ip], note: `add:${ip}` });
    } catch {
      redirect("/admin/geo-gate?error=write_failed");
    }
  }
  revalidatePath("/admin/geo-gate");
  redirect("/admin/geo-gate?ok=added");
}

export async function removeGeoGateIpAction(formData: FormData) {
  await requireAdminAction();
  const ip = normalizeGeoGateIp(formData.get("ip"));
  if (!ip) redirect("/admin/geo-gate?error=invalid_ip");
  try {
    const cur = await readGeoGateState();
    await writeGeoGateState({
      ...cur,
      allowIps: cur.allowIps.filter((v) => v !== ip),
      note: `remove:${ip}`,
    });
  } catch {
    redirect("/admin/geo-gate?error=write_failed");
  }
  revalidatePath("/admin/geo-gate");
  redirect("/admin/geo-gate?ok=removed");
}
