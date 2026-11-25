import { NextResponse, type NextRequest } from "next/server";
import { buildPostFacts, postMarkdown } from "@/lib/post-facts";
import { getPost } from "@/lib/queries";
import { SITE_URL } from "@/lib/seo-geo";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

function parseId(req: NextRequest): number | null {
  const match = /\/p\/(\d+)\.md$/.exec(req.nextUrl.pathname);
  const id = Number(match?.[1] ?? "");
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

/** 单帖 Markdown 镜像：noindex，避免与 canonical HTML 竞争索引 */
export async function GET(req: NextRequest, _ctx: { params: Promise<Record<string, never>> }) {
  const id = parseId(req);
  const post = id ? await getPost(id) : null;
  if (!post) {
    return new NextResponse("Not found", {
      status: 404,
      headers: { "Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow" },
    });
  }

  const facts = buildPostFacts(post, SITE_URL);
  const body = postMarkdown(facts, post.content);
  return new NextResponse(body, {
    headers: {
      "Content-Type": "text/markdown; charset=utf-8",
      "Cache-Control": "public, max-age=600, s-maxage=3600",
      "X-Robots-Tag": "noindex, nofollow",
    },
  });
}
