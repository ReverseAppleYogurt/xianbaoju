import { NextResponse, type NextRequest } from "next/server";
import { buildPostFacts } from "@/lib/post-facts";
import { getPost } from "@/lib/queries";
import { SITE_URL, jsonLdSafe } from "@/lib/seo-geo";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

function parseId(req: NextRequest): number | null {
  const match = /\/p\/(\d+)\.facts\.json$/.exec(req.nextUrl.pathname);
  const id = Number(match?.[1] ?? "");
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

const NOT_FOUND_HEADERS = {
  "Cache-Control": "no-store",
  "X-Robots-Tag": "noindex, nofollow",
};

/** 单帖事实 JSON：机器副本，noindex；正文用 jsonLdSafe 同款转义防 </script> 注入 */
export async function GET(req: NextRequest, _ctx: { params: Promise<Record<string, never>> }) {
  const id = parseId(req);
  const post = id ? await getPost(id) : null;
  if (!post) {
    return new NextResponse("Not found", { status: 404, headers: NOT_FOUND_HEADERS });
  }

  const facts = buildPostFacts(post, SITE_URL);
  return new NextResponse(JSON.stringify(jsonLdSafe(facts), null, 2), {
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "public, max-age=600, s-maxage=3600",
      "X-Robots-Tag": "noindex, nofollow",
    },
  });
}
