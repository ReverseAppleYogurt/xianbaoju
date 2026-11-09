import { headers } from "next/headers";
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

/**
 * 后台写操作的额外闸门：校验同源请求特征并留审计日志。
 *
 * 边界说明（必须如实记录）：Origin / Sec-Fetch-Site 只能挡跨站 CSRF。
 * 同源 XSS 与真实用户处于同一执行环境，浏览器会自动带上 HttpOnly cookie，
 * 且能复制所有请求特征，因此这里**不能**阻断「同源 XSS 冒充管理员调用 action」。
 * 彻底阻断需要二次口令 / WebAuthn / 后台独立 origin，属产品与部署决策。
 */
export async function requireAdminAction(): Promise<void> {
  await requireAdmin();

  const h = await headers();
  const host = h.get("host");
  const origin = h.get("origin");
  let badOrigin = false;
  // "null" 是浏览器对 sandbox / file: 的合法取值，不代表跨站；此时只依赖 Sec-Fetch-Site
  if (origin && origin !== "null") {
    try {
      const parsed = new URL(origin);
      badOrigin = Boolean(host && parsed.host !== host);
    } catch {
      badOrigin = true;
    }
  }
  if (badOrigin) redirect("/admin/login");

  const fetchSite = h.get("sec-fetch-site");
  if (fetchSite && !["same-origin", "same-site", "none"].includes(fetchSite)) {
    redirect("/admin/login");
  }

  console.warn(
    JSON.stringify({
      event: "admin_action",
      host: (host ?? "").slice(0, 80),
      fetchSite,
      ua: (h.get("user-agent") ?? "").slice(0, 120),
    })
  );
}
