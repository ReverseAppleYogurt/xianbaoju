import { Fragment } from "react";
import { splitByTerms } from "@/lib/terms";

/**
 * 关键词高亮：把标题里命中的片段包成 <mark>。
 * 只用 React 节点拼接（不做 dangerouslySetInnerHTML），标题里带 < > 也不会出问题。
 */
export default function Highlight({ text, terms }: { text: string; terms?: string[] }) {
  if (!terms || terms.length === 0) return <>{text}</>;

  return (
    <>
      {splitByTerms(text, terms).map((part, i) =>
        part.hit ? (
          <mark key={i} className="hl">
            {part.text}
          </mark>
        ) : (
          <Fragment key={i}>{part.text}</Fragment>
        )
      )}
    </>
  );
}
