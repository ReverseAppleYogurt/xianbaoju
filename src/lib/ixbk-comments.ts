import crypto from "node:crypto";
import * as cheerio from "cheerio";
import { stripTags } from "./html.ts";
import { normCommentText, parseCommentText } from "./cjx8-comments.ts";

/**
 * 解析线报酷（news.ixbk.net）详情页评论区。
 *
 * 实测结构（2026-11-15）：
 *   <div id="comment">
 *     <div class="comment-list">
 *       <div class="title">评论列表<span class="xb-cmtn">3 条</span>…</div>
 *       <div class="ul">
 *         <div class="li transition">
 *           <span class="louzhutoux xb-cmtav lzav">白</span>
 *           <div class="clbody">
 *             <div class="cinfo">
 *               <span class="author"><a href="/record/weibo/白菜.html">白菜</a>
 *                 <span class="level-mark level-louzu">楼主</span></span>
 *               <span class="c-time">2026-11-11 15:33:14</span>
 *               <span class="c-ip">广东</span><span class="cmt-fl">1L</span>
 *             </div>
 *             <div class="c-neirong">正文
 *               <div class="c-dianping">
 *                 <span class="dianpingming"><a>yangdan_fei</a></span>
 *                 <span class="dianpingshijian">2026-11-11 15:35:58</span>
 *                 <div class="dianpingneirong">263954391<div class="tishi">AI 助手提示…</div></div>
 *               </div>
 *             </div>
 *           </div>
 *         </div>
 *       </div>
 *     </div>
 *   </div>
 *
 * 约定：
 * - 只保留「一级评论 + 楼中楼回复」，不做分页（首屏评论足够，翻页会成倍放大请求）；
 * - 楼中楼回复拍平成独立评论，父评论压进 quote，详情页已有 blockquote 渲染位；
 * - `.tishi` 是站方 AI 助手生成的「已把京东 ID 转成链接」提示，含 `u.jd.com` 外链，
 *   属于来源站的增值文案而非用户评论，整块剔除；
 * - 时间必须是完整日期（YYYY-MM-DD HH:mm[:ss]），缺失/非法一律丢弃，
 *   不用抓取时间顶替（否则每次重抓都会造出一条「刚刚」的假评论）。
 */
export type IxbkComment = {
  author: string;
  /** YYYY-MM-DD HH:mm:ss（来源站时间，非抓取时间） */
  createdAt: string;
  content: string;
  quote: string;
  isAuthor: boolean;
  /** 稳定指纹，配合 comments 表的 (post_id, source, source_id) 唯一索引去重 */
  sourceId: string;
  /** 与 `[链接]` 占位顺序对齐的原始链接（空串表示该占位内没有可提取的合法 URL） */
  links: string[];
};

const MAX_TOP_COMMENTS = 30;
const MAX_REPLIES_PER = 5;
const MAX_TOTAL = 60;
const MAX_CONTENT = 500;
const QUOTE_MAX = 80;

/** 评论来源标识：写入 comments.source，详情页据此打「原帖」标签与免责说明 */
export const IXBK_COMMENT_SOURCE = "ixbk";

/** `2026-11-11 15:33:14` / `2026-11-11 15:33` → 统一到秒；非法返回空串 */
export function normCommentStamp(raw: string): string {
  const s = String(raw ?? "").trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(s);
  if (!m) return "";
  const [y, mo, d, h, mi, se] = [m[1], m[2], m[3], m[4], m[5], m[6] ?? "00"];
  // 逐字段范围校验：Date 会把 13 月/32 日静默滚到下月，脏时间不能靠 Date 兜底
  if (+mo < 1 || +mo > 12 || +d < 1 || +d > 31 || +h > 23 || +mi > 59 || +se > 59) return "";
  const probe = new Date(Date.UTC(+y, +mo - 1, +d));
  if (probe.getUTCMonth() !== +mo - 1 || probe.getUTCDate() !== +d) return "";
  return `${y}-${mo}-${d} ${h}:${mi}:${se}`;
}

function fingerprint(author: string, createdAt: string, content: string, quote: string): string {
  return crypto
    .createHash("sha1")
    .update(`ixbk|${author}|${createdAt}|${content}|${quote}`)
    .digest("hex")
    .slice(0, 16);
}

/** 评论正文清洗（先剔除站方助手提示，再走 cjx8 同款脱敏/限长规则）并提取正文链接 */
function cleanComment(html: string): { content: string; links: string[] } {
  const parsed = parseCommentText(stripTags(html ?? ""));
  return { content: parsed.content.slice(0, MAX_CONTENT), links: parsed.links };
}

/**
 * 详情页 HTML → 评论列表。纯函数，不做网络与数据库。
 * 时间全部取自来源站，不依赖当前时间。
 */
export function parseIxbkComments(html: string): IxbkComment[] {
  const $ = cheerio.load(html ?? "");
  const out: IxbkComment[] = [];
  const seen = new Set<string>();

  const root = $("#comment .comment-list").first();
  if (!root.length) return out;

  root
    .children(".ul")
    .children(".li")
    .slice(0, MAX_TOP_COMMENTS)
    .each((_, el) => {
      if (out.length >= MAX_TOTAL) return false;
      const item = $(el);
      const info = item.find(".clbody > .cinfo").first();
      const author =
        normCommentText(info.find(".author a").first().text() || "").split("\n")[0] || "匿名";
      const createdAt = normCommentStamp(info.find(".c-time").first().text());
      const isAuthor = info.find(".level-louzu").length > 0;
      const body = item.find(".c-neirong").first();

      // 一级评论正文必须先把楼中楼整块摘掉：`.c-dianping` 嵌在 `.c-neirong` 里，
      // 直接取 html 会把回复的作者/时间/正文全拼进父评论（实测出现「正文+作者+时间+回复」粘成一串）
      const bodyClone = body.clone();
      bodyClone.find(".c-dianping").remove();
      // 站方 AI 助手提示也可能直接挂在 `.c-neirong` 下（不只是楼中楼里），必须一并剔除
      bodyClone.find(".tishi").remove();
      const { content, links } = cleanComment(bodyClone.html() ?? "");
      if (createdAt && content) {
        const key = `${author}|${createdAt}|${content}`;
        if (!seen.has(key)) {
          seen.add(key);
          out.push({
            author,
            createdAt,
            content,
            quote: "",
            isAuthor,
            sourceId: fingerprint(author, createdAt, content, ""),
            links,
          });
        }
      }

      // 楼中楼：父评论作者/正文压进 quote，回复自身作为独立评论
      const parentLabel = content ? `${author}：${content.slice(0, QUOTE_MAX)}` : author;
      body
        .find(".c-dianping")
        .slice(0, MAX_REPLIES_PER)
        .each((__, rel) => {
          if (out.length >= MAX_TOTAL) return false;
          const r = $(rel);
          const rAuthor =
            normCommentText(
              r.find(".dianpingming a").first().text() ||
                r.find(".dianpingming").first().text() ||
                ""
            ).split("\n")[0] || "匿名";
          const rTime = normCommentStamp(r.find(".dianpingshijian").first().text());
          const replyClone = r.find(".dianpingneirong").first().clone();
          replyClone.find(".tishi").remove();
          const { content: rContent, links: rLinks } = cleanComment(replyClone.html() ?? "");
          if (!rTime || !rContent) return;
          const key = `${rAuthor}|${rTime}|${rContent}|${parentLabel}`;
          if (seen.has(key)) return;
          seen.add(key);
          out.push({
            author: rAuthor,
            createdAt: rTime,
            content: rContent,
            quote: parentLabel,
            isAuthor: false,
            sourceId: fingerprint(rAuthor, rTime, rContent, parentLabel),
            links: rLinks,
          });
        });
    });

  return out;
}

/** 评论区总数字样（「3 条」），用于判断是否解析到全部评论；取不到返回 -1 */
export function declaredCommentCount(html: string): number {
  const m = /<span class="xb-cmtn">\s*(\d+)\s*条\s*<\/span>/.exec(html ?? "");
  return m ? Number(m[1]) : -1;
}
