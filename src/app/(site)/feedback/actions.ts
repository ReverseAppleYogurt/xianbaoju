"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { addFeedback, recentFeedbackExists } from "@/lib/queries";
import { rateLimit } from "@/lib/ratelimit";
import { clientIp } from "@/lib/req";

const MAX_CONTENT = 500;
const MAX_CONTACT = 60;
const MAX_URL = 300;

/** 表单字段只接受字符串；同名 File 字段按空串处理，避免出现 "[object File]" */
function text(formData: FormData, name: string): string {
  const value = formData.get(name);
  return typeof value === "string" ? value : "";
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
  // 未配 TRUST_PROXY 时 per-IP 桶会变成全站 3 条/10 分钟：跳过它，只留全站兜底。
  const perIpOk = ip === "local" || rateLimit(`feedback:${ip}`, 3, 10 * 60_000).ok;
  if (!perIpOk || !rateLimit("feedback:__global", 60, 10 * 60_000).ok) {
    redirect("/feedback?error=rate");
  }

  // 同一内容 10 分钟内只收一次，防重复提交与连点
  if (await recentFeedbackExists(content, 10)) redirect("/feedback?error=dup");

  const contact = text(formData, "contact").replace(/\s+/g, " ").trim().slice(0, MAX_CONTACT);
  const pageUrl = text(formData, "pageUrl").trim().slice(0, MAX_URL);

  await addFeedback({ content, contact, pageUrl });

  revalidatePath("/feedback");
  redirect("/feedback?ok=1");
}
