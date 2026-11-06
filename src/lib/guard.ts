import { redirect } from "next/navigation";
import { isAdmin } from "./auth";

/**
 * Server Action 的安全边界。
 * 布局里的 isAdmin 只保护「渲染」，直接 POST action id 可以绕过——
 * 所以每个后台 action 内部都必须再校验一次。
 */
export async function requireAdmin(): Promise<void> {
  if (!(await isAdmin())) redirect("/admin/login");
}
