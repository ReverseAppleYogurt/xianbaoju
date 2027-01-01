"use server";

import { revalidatePath } from "next/cache";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { addFeedbackIfNotRecent, applyFeedbackReport, getPost } from "@/lib/queries";
import { rateLimit } from "@/lib/ratelimit";
import { clientIp } from "@/lib/req";
import { makeFeedbackReporterKey } from "@/lib/stat";
import { requireHumanVerification } from "@/lib/human-guard";
import { findContentProblem } from "@/lib/content-guard";

const MAX_CONTENT = 500;
const MAX_CONTACT = 60;
const MAX_URL = 300;

/** 表单字段只接受字符串；同名 File 字段按空串处理，避免出现 "[object File]" */
function text(formData: FormData, name: string): string {
  const value = formData.get(name);
  return typeof value === "string" ? value : "";
}

/** 只从服务端 Referer 派生同源 origin+path，丢弃 query/hash，不信任表单隐藏字段 */
async function safePageUrl(): Promise<string> {
  const hdrs = await headers();
  const raw = hdrs.get("referer") ?? "";
  const host = (hdrs.get("host") ?? "").toLowerCase();
  if (!raw || !host) return "";
  try {
    const url = new URL(raw);
    if (url.host.toLowerCase() !== host) return "";
    return `${url.origin}${url.pathname}`.slice(0, MAX_URL);
  } catch {
    return "";
  }
}

export async function submitFeedbackAction(formData: FormData) {
  // 反垃圾：先去掉外链再压空白，长度按清理后的内容算
  const content = text(formData, "content")
    .replace(/https?:\/\/\S+/gi, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_CONTENT);
  if (!content) redirect("/feedback?error=empty");

  const ip = await clientIp();
  const contact = text(formData, "contact").replace(/\s+/g, " ").trim().slice(0, MAX_CONTACT);
  if (findContentProblem(content) || findContentProblem(contact)) {
    redirect("/feedback?error=content");
  }
  // 未配 TRUST_PROXY 时 per-IP 桶会变成全站 3 条/10 分钟：跳过它，只留全站兜底。
  const perIpOk = ip === "local" || rateLimit(`feedback:${ip}`, 3, 10 * 60_000).ok;
  if (!perIpOk || !rateLimit("feedback:__global", 60, 10 * 60_000).ok) {
    redirect("/feedback?error=rate");
  }

  // L2 人机验证：会写 contact 等可能含 PII 的字段，必须先过验证码或 10 分钟通过票据。
  // 不再传 contact 作退避 subject：contact 是用户可填字段，拿它当 subject 会让攻击者
  // 定向把某个联系方式打进 60s~1h 冷却。只按 IP 桶退避；local/unknown（无可信 IP）时
  // subject 缺省 → 摘要为 ""、不建 subject 桶，退避恒放行，仅剩验证码校验本身兜底。
  const human = await requireHumanVerification(formData, ip);
  if (!human.ok) redirect(`/feedback?error=${human.code}`);

  const pageUrl = await safePageUrl();
  // 举报入口带的 postId 必须在这里复核：隐藏字段可被伪造，只有「已发布帖」才允许关联，
  // 否则攻击者能把任意 id（含未发布/回收帖）写进反馈表，干扰运营撤下动作。
  const postRaw = text(formData, "postId");
  const postId =
    /^[1-9]\d*$/.test(postRaw) && Number.isSafeInteger(Number(postRaw)) ? Number(postRaw) : 0;
  const targetPost = postId ? await getPost(postId) : undefined;

  // 同一内容 10 分钟内只收一次：去重检查与 INSERT 在同一同步事务（CON-01），
  // 返回 0 表示命中重复窗口（含并发连点），按重复处理。
  const feedbackId = await addFeedbackIfNotRecent(
    {
      content,
      contact,
      pageUrl,
      postId: targetPost ? postId : 0,
    },
    10
  );
  if (!feedbackId) redirect("/feedback?error=dup");
  // 2026-12-05 策略：前置不再人工审核；同一帖满 2 个不同人举报才把对应帖转回人工队列。
  // 2026-12-16 加固：去重键只按 IP 前缀（/24 或 IPv6 /48）派生，不再混入可随意更换的 UA，
  // 否则同 IP 换 UA 即可重复计数凑满 2 票。只存 HMAC 摘要，不存原始 IP/UA；同人反复举报只算一次。
  if (targetPost) {
    await applyFeedbackReport({
      postId,
      reporterKey: makeFeedbackReporterKey({ ip }),
      feedbackId,
    });
  }

  revalidatePath("/feedback");
  redirect("/feedback?ok=1");
}
