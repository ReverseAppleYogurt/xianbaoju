import { cspEnabled } from "./csp.ts";

/**
 * 生产安全配置自检（纯函数，不依赖 next/headers，可被启动钩子与单测复用）。
 *
 * 设计取舍：
 * - 默认只「响亮报错」，不直接 exit：现有单实例部署可能靠临时随机密钥跑，
 *   贸然拒绝启动会把站点打死；确需强约束时显式设 SECURITY_STRICT=1。
 * - 只输出 code/level，不输出密钥值或完整文案，避免日志二次泄露。
 */
export type SecurityConfigIssue = {
  code: string;
  level: "critical" | "warn";
  message: string;
};

type Env = Record<string, string | undefined>;

function read(env: Env, name: string): string {
  return (env[name] ?? "").trim();
}

export function securityConfigIssues(env: Env = process.env): SecurityConfigIssue[] {
  if (env.NODE_ENV !== "production") return [];

  const issues: SecurityConfigIssue[] = [];
  const adminPassword = read(env, "ADMIN_PASSWORD");
  const adminSecret = read(env, "ADMIN_SECRET");
  const workerToken = read(env, "WORKER_TOKEN");
  const userSecret = read(env, "USER_SECRET");
  const imgSecret = read(env, "IMG_PROXY_SECRET");

  if (!adminPassword) {
    issues.push({
      code: "admin-password-missing",
      level: "critical",
      message: "未设置 ADMIN_PASSWORD：后台口令为进程内随机值，重启失效",
    });
  }
  if (!adminSecret) {
    issues.push({
      code: "admin-secret-missing",
      level: "critical",
      message: "未设置 ADMIN_SECRET：后台会话使用进程内临时密钥",
    });
  }
  if (!workerToken) {
    issues.push({
      code: "worker-token-missing",
      level: "critical",
      message: "未设置 WORKER_TOKEN：采集接口将复用 ADMIN_SECRET（一钥多职）",
    });
  } else if (adminSecret && workerToken === adminSecret) {
    issues.push({
      code: "worker-token-reused",
      level: "critical",
      message: "WORKER_TOKEN 与 ADMIN_SECRET 相同：采集令牌可离线伪造后台会话",
    });
  }
  if (!userSecret) {
    issues.push({
      code: "user-secret-missing",
      level: "warn",
      message: "未设置 USER_SECRET：用户会话将复用 ADMIN_SECRET（一钥多职）",
    });
  } else if (adminSecret && userSecret === adminSecret) {
    issues.push({
      code: "user-secret-reused",
      level: "critical",
      message: "USER_SECRET 与 ADMIN_SECRET 相同：用户会话密钥可伪造后台会话",
    });
  }
  if (!imgSecret && adminSecret) {
    issues.push({
      code: "img-secret-reused",
      level: "warn",
      message: "未设置 IMG_PROXY_SECRET：图片签名复用 ADMIN_SECRET（建议独立）",
    });
  } else if (imgSecret && adminSecret && imgSecret === adminSecret) {
    issues.push({
      code: "img-secret-reused",
      level: "warn",
      message: "IMG_PROXY_SECRET 与 ADMIN_SECRET 相同：建议使用独立密钥",
    });
  }
  if (!read(env, "TRUST_PROXY")) {
    issues.push({
      code: "trust-proxy-missing",
      level: "warn",
      message: "未设置 TRUST_PROXY：所有请求共用 local 限流桶，per-IP 限流失效",
    });
  }
  return issues;
}

export type SecurityFlags = {
  csp: boolean;
  trustProxy: boolean;
  secretsReady: boolean;
  issueCount: number;
};

/** 只暴露布尔/计数，供健康检查与外部拨测使用；不泄露任何密钥或文案。 */
export function securityFlags(env: Env = process.env): SecurityFlags {
  const issues = securityConfigIssues(env);
  return {
    // 必须复用 cspEnabled：否则 development + CSP_ENFORCE=1 时探针会说谎
    csp: cspEnabled({ NODE_ENV: env.NODE_ENV, CSP_ENFORCE: env.CSP_ENFORCE }),
    trustProxy: Boolean(read(env, "TRUST_PROXY")),
    secretsReady: !issues.some((issue) => issue.level === "critical"),
    issueCount: issues.length,
  };
}
