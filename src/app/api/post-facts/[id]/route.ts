import { NextResponse } from "next/server";
import { buildPostFacts } from "@/lib/post-facts";
import { getPost } from "@/lib/queries";
import { SITE_URL, jsonLdSafe } from "@/lib/seo-geo";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const HEADERS = {
  "Cache-Control": "public, max-age=600, s-maxage=3600",
  "X-Robots-Tag": "noindex, nofollow",
};

/** /p/:id.facts.json 的 rewrite 目标 */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const id = Number((await params).id);
  const post = Number.isSafeInteger(id) && id > 0 ? await getPost(id) : null;
  if (!post) {
    return new NextResponse("Not found", {
      status: 404,
      headers: { "Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow" },
    });
  }
  const facts = jsonLdSafe(buildPostFacts(post, SITE_URL));
  return new NextResponse(facts, {
    headers: { "Content-Type": "application/json; charset=utf-8", ...HEADERS },
  });
}
