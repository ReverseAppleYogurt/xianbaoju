import type { OAuthProvider } from "./oauth-config";

/** QQ token 接口返回 form 串：access_token=...&expires_in=... */
export function parseFormToken(text: string): string {
  try {
    const params = new URLSearchParams(String(text ?? ""));
    return (params.get("access_token") ?? "").trim();
  } catch {
    return "";
  }
}

/** QQ /me 返回 callback( {"client_id":"...","openid":"..."} ); */
export function parseJsonpObject(text: string): Record<string, unknown> | null {
  const raw = String(text ?? "");
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const value = JSON.parse(raw.slice(start, end + 1));
    return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** 微博 token 接口返回 JSON：{access_token, uid, ...} */
export function parseJsonToken(text: string): { accessToken: string; uid: string } | null {
  const value = parseJsonpObject(text);
  if (!value) return null;
  const accessToken = typeof value.access_token === "string" ? value.access_token.trim() : "";
  const uid = typeof value.uid === "string" ? value.uid.trim() : "";
  if (!accessToken || !uid) return null;
  return { accessToken, uid };
}

/** 平台资料接口可能带 BOM / 包裹文本，统一剥掉再当 JSON 解析 */
export function parseProfileObject(raw: string): Record<string, unknown> | null {
  const text = String(raw ?? "")
    .replace(/^\uFEFF/, "")
    .trim();
  if (!text) return null;
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const value = JSON.parse(text.slice(start, end + 1));
    return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * 平台可能返回 200 + 错误体（如微博未审核应用的 21321），
 * 这里只提取错误码用于日志，绝不记录响应正文与任何 token。
 */
export function profileErrorCode(raw: string): string {
  const value = parseProfileObject(raw);
  if (!value) return "";
  const code = value.error_code;
  if (typeof code === "number" || typeof code === "string") {
    const text = String(code).replace(/\D/g, "").slice(0, 8);
    return text ? `error_${text}` : "";
  }
  return "";
}

/**
 * 取平台昵称：QQ 用 nickname，微博优先 screen_name（部分返回只有 name）。
 * 返回空串表示「没有拿到可用昵称」，由调用方决定回落中性名。
 */
export function displayNameFromProfile(provider: OAuthProvider, raw: string): string {
  const obj = parseProfileObject(raw);
  if (!obj) return "";
  const fields = provider === "qq" ? ["nickname"] : ["screen_name", "name"];
  for (const field of fields) {
    const candidate = obj[field];
    if (typeof candidate === "string" && candidate.trim()) return candidate;
  }
  return "";
}
