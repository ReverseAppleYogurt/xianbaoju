import { cookies, headers } from "next/headers";
import { resolveCookieSecure } from "./cookie-secure.ts";
import {
  HUMAN_COOKIE,
  HUMAN_TTL_MS,
  HUMAN_VID_COOKIE,
  makeHumanTicket,
  newHumanVid,
  verifyHumanTicket,
} from "./human-ticket-core.ts";

export { HUMAN_COOKIE, HUMAN_TTL_MS, HUMAN_VID_COOKIE } from "./human-ticket-core.ts";

async function requestIsHttps(): Promise<boolean> {
  const h = await headers();
  return resolveCookieSecure(h.get("x-forwarded-proto"), process.env.NODE_ENV);
}

/** 仅在 Server Action / Route Handler 中调用 */
export async function issueHumanCookie(ip: string, ua: string): Promise<void> {
  const jar = await cookies();
  const vid = jar.get(HUMAN_VID_COOKIE)?.value || newHumanVid();
  const options = {
    httpOnly: true,
    sameSite: "lax" as const,
    secure: await requestIsHttps(),
    path: "/",
    maxAge: Math.floor(HUMAN_TTL_MS / 1000),
  };
  jar.set(HUMAN_VID_COOKIE, vid, options);
  jar.set(HUMAN_COOKIE, makeHumanTicket(ip, ua, vid), options);
}

/** 仅在 Server Action / Route Handler 中调用；返回票据是否有效 */
export async function hasValidHumanCookie(ip: string, ua: string): Promise<boolean> {
  const jar = await cookies();
  const vid = jar.get(HUMAN_VID_COOKIE)?.value ?? "";
  return verifyHumanTicket(jar.get(HUMAN_COOKIE)?.value ?? "", ip, ua, vid);
}
