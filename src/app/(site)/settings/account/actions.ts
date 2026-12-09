"use server";

import { randomUUID } from "node:crypto";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { checkUserAccountOpLimit } from "@/lib/login-limits";
import {
  buildUserDataExport,
  deleteUserAccount,
  insertUserOpLog,
  listUserOps,
} from "@/lib/queries";
import { clientIp } from "@/lib/req";
import { oauthEmailProvider } from "@/lib/oauth-identity";
import { clearUserCookie, requireUserAction } from "@/lib/user-auth";

export type ExportActionResult =
  | { ok: true; filename: string; contentType: "application/json"; content: string }
  | { ok: false; error: "auth" | "origin" | "rate" | "internal" };

export async function exportAccountDataAction(): Promise<ExportActionResult> {
  const user = await requireUserAction();
  const ip = await clientIp();
  if (!checkUserAccountOpLimit("export", user.id, ip)) return { ok: false, error: "rate" };

  try {
    const data = await buildUserDataExport(user.id);
    if (!data) return { ok: false, error: "auth" };
    await insertUserOpLog({
      userId: user.id,
      email: user.email,
      operation: "export",
      requestId: randomUUID(),
      channel: "web",
      detail: { tables: { favorites: data.favorites.length, readMarks: data.readMarks.length } },
    });
    return {
      ok: true,
      filename: `xianbaoju-account-${user.id}-${new Date().toISOString().slice(0, 10)}.json`,
      contentType: "application/json",
      content: JSON.stringify(data, null, 2),
    };
  } catch {
    return { ok: false, error: "internal" };
  }
}

export async function deleteAccountAction(formData: FormData) {
  const user = await requireUserAction();
  const rawConfirm = String(formData.get("confirmEmail") ?? "").trim();
  const confirm = rawConfirm.toLowerCase();
  // 第三方账号没有真实邮箱（email 是 @oauth.local 占位地址），改认「删除」二字；
  // 邮箱账号仍要求逐字输入当前邮箱。
  const confirmOk =
    oauthEmailProvider(user.email) !== null
      ? rawConfirm === "删除"
      : confirm === user.email.trim().toLowerCase();
  if (!confirmOk) {
    redirect("/settings/account?error=confirm");
  }

  const ip = await clientIp();
  if (!checkUserAccountOpLimit("delete", user.id, ip)) {
    redirect("/settings/account?error=rate");
  }

  const includeEmailSubscription = formData.get("includeEmailSubscription") === "on";
  // redirect() 靠抛 NEXT_REDIRECT 实现，放在 try 内会被 catch 吞成 ?error=internal。
  // 与 login/actions.ts 一致：只把真正可能失败的删除放进 try。
  let result: Awaited<ReturnType<typeof deleteUserAccount>> | undefined;
  try {
    result = await deleteUserAccount(user.id, user.email, {
      includeEmailSubscription,
      audit: {
        userId: user.id,
        email: user.email,
        operation: "delete",
        requestId: randomUUID(),
        channel: "web",
        detail: { includeEmailSubscription },
      },
    });
  } catch {
    redirect("/settings/account?error=internal");
  }
  if (!result) redirect("/settings/account?error=confirm");
  // 缓存失效是非关键步骤：删除已成功后即使它抛错，也不能吞掉 cookie 清理或把主路径改成 error=internal。
  try {
    revalidatePath("/");
  } catch {
    // 下次自然失效/进程重启会重建缓存，账号已删除这一事实不变。
  }
  await clearUserCookie();
  redirect("/?account=deleted");
}

export async function listAccountOps() {
  const user = await requireUserAction();
  return listUserOps(user.id, 20);
}
