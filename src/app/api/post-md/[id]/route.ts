import { NextResponse } from "next/server";
import { buildPostFacts, postMarkdown } from "@/lib/post-facts";
import { getPost } from "@/lib/queries";
import { SITE_URL } from "@/lib/seo-geo";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const HEADERS = {
  "Cache-Control": "public, max-age=600, s-maxage=3600",
  "X-Robots-Tag": "noindex, nofollow",
};

/** /p/:id.md 的 rewrite 目标：Next 的 `[id].md` 段名不会被 Next 16 正确解析，统一落到普通动态段 */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const id = Number((await params).id);
  const post = Number.isSafeInteger(id) && id > 0 ? await getPost(id) : null;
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
      Link: `<${facts.links.canonical}>; rel="canonical"`,
      ...HEADERS,
    },
  });
}
