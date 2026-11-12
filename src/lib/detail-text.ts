/**
 * 详情页正文清洗（纯函数，不依赖运行时 IO）。
 *
 * 聚合站详情页的 `.article-content` 常常取不到，兜底选择器（article/main）会把
 * 面包屑、作者行、举报、版权声明、评论区、甚至内联 <script> 一起抓进来。
 * 这里负责把这类模板噪声去掉，只留正文段落。
 */

import { stripExpandPlaceholder } from "./post-cta.ts";

/** 整行匹配这些模式就直接丢弃 */
const DROP_LINE_RES = [
  /^首页\s*\/.*$/, // 面包屑：首页/微博线报/果蔬/文章
  /^.*版权说明[:：].*$/,
  /^本文由.*抓取更新.*$/,
  /^本文由访客.*$/,
  /^评论列表.*$/,
  /^交流板块.*$/,
  /^交流列表.*$/,
  /^原帖还没有人评论.*$/,
  /^欢迎您发表评论.*$/,
  /^发布评论$/,
  /^取消回复$/,
  /^举报$/,
  /^待反馈.*$/,
  /^查看原文.*$/,
  /^原文收藏.*$/,
  /^收藏复制.*$/,
  /^复制文案.*$/,
  /^重抓$/,
  /^\d{4}年\d{1,2}月\d{1,2}日(?:\s+\d{1,2}:\d{2})?$/, // 详情页作者行下的日期
  /^\s*(?:var|let|const|function|if|for|while|try|catch)\b.*$/,
  /^\(\s*(?:function|\(\))\b.*$/, // 内联脚本残片：(function(){
  /^\s*[(){}\[\];,.]{1,4}\s*$/,
  /^(?:…|\.{2,})\s*展开(?:全文)?$/, // 列表 tooltip 的截断快照控件文案
];

/** 行内出现这些就整行丢弃（评论/脚本尾巴） */
const DROP_LINE_HINTS = ["window.xbCmt", "document.getElementById", "icon-comment", "data-sbmods"];

/**
 * detailHtmlToText 会把 <a href> 展开成「锚文本 + 绝对 URL」明文；锚文本恰好是
 * 下面这些占位词时，整行会命中 DROP_LINE_RES 的模板行正则而被删掉，刚补回来的
 * 商品/领券链接又消失。只对这种组合豁免，含 URL 的面包屑/版权/脚本残片行
 * 仍按原规则删除，避免正文清洗整体放松。
 */
const ANCHOR_URL_LINE_RE = /^(?:查看原文|原文收藏|收藏复制|复制文案|网页链接)\s+https?:\/\//i;

export function cleanDetailText(input: string, maxChars = 1500): string {
  const text = String(input ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/\u00a0/g, " ");

  const kept: string[] = [];
  for (const rawLine of text.split("\n")) {
    const line = rawLine.replace(/[ \t]{2,}/g, " ").trim();
    if (!line) continue;
    if (DROP_LINE_HINTS.some((hint) => line.includes(hint))) continue;
    if (DROP_LINE_RES.some((re) => re.test(line)) && !ANCHOR_URL_LINE_RE.test(line)) continue;
    kept.push(line);
  }

  const joined = stripExpandPlaceholder(kept.join("\n"))
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (joined.length <= maxChars) return joined;
  const cut = joined.slice(0, maxChars);
  // 按最近的换行/空白回退：正文里保留了 URL 明文，硬切会把最后一条 URL 拦腰截断，
  // renderContent 随后把这个残缺前缀 linkify 成死链（用户点进去 404）。
  // 宁可整条丢掉，也不留半截；回退点太靠前（丢掉大半正文）时仍按原切点。
  const lastBreak = Math.max(cut.lastIndexOf("\n"), cut.lastIndexOf(" "));
  return (lastBreak > maxChars / 2 ? cut.slice(0, lastBreak) : cut).trimEnd();
}

/** 判断正文是否已经被旧版抓取器污染（含模板噪声） */
export function looksPolluted(content: string): boolean {
  const text = String(content ?? "");
  return /版权说明|window\.xbCmt|首页\/.*\/文章|\(function\s*\(\)|^\s*\d{4}年\d{1,2}月\d{1,2}日\s*$/m.test(
    text
  );
}
