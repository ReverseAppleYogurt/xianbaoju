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

export function displayNameFromProfile(provider: OAuthProvider, raw: string): string {
  let value = "";
  try {
    const parsed = JSON.parse(String(raw ?? ""));
    if (parsed && typeof parsed === "object") {
      const obj = parsed as Record<string, unknown>;
      const field = provider === "qq" ? "nickname" : "screen_name";
      const candidate = obj[field];
      if (typeof candidate === "string") value = candidate;
    }
  } catch {
    // 平台资料接口异常不影响登录，回落中性昵称
  }
  return value;
}
