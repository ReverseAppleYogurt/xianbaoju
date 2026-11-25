import crypto from "node:crypto";

/**
 * 用户数据导出/删除的共享口径（U3）。
 * 审计只保留不可逆邮箱摘要，不写邮箱原文、IP 或 UA。
 */
export const USER_DATA_TABLES = [
  "users",
  "login_codes",
  "favorites",
  "read_marks",
  "push_rules",
  "push_subscriptions",
  "push_channels",
  "push_logs",
] as const;

export type UserOpAudit = {
  userId: number;
  email: string;
  operation: "export" | "delete";
  requestId: string;
  channel: "web" | "cli";
  actor?: "self" | "cli" | "admin";
  detail: unknown;
  exportPath?: string;
  backupPath?: string;
  status?: "success" | "failed" | "not_found";
  error?: string;
};

export function userEmailHmac(email: string): string {
  const value = String(email ?? "")
    .trim()
    .toLowerCase();
  const secret =
    process.env.USER_DATA_AUDIT_SECRET?.trim() ||
    process.env.USER_SECRET?.trim() ||
    process.env.ADMIN_SECRET?.trim();
  if (!secret || !value) return "";
  return crypto.createHmac("sha256", secret).update(value).digest("hex").slice(0, 64);
}
