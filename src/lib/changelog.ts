/**
 * CHANGELOG.md 的纯解析：把最新版本转成可直接渲染的「更新简介」。
 * 不依赖 fs / next，便于单测锁定格式；/about 用它替代手写的「详见 CHANGELOG.md」提示。
 */
export type ChangelogEntry = {
  title: string;
  items: string[];
};

const BULLET_RE = /^\s*(?:[-*+]|\d+[.)])\s+(.+)$/;

/** 去掉轻量 markdown 标记，保留纯文本（React 渲染会再做 HTML 转义） */
function plain(text: string): string {
  return text
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .trim();
}

/**
 * 解析 CHANGELOG.md，返回最新的 limit 个版本。
 * 兼容 `- ` 无序列表与 `1. ` / `1) ` 编号列表（仓库现用编号列表）。
 */
export function parseChangelog(raw: string, limit = 1): ChangelogEntry[] {
  if (!raw) return [];
  return raw
    .split(/^##\s+/m)
    .slice(1)
    .map((section) => {
      const lines = section.split("\n");
      const title = plain(lines[0] ?? "");
      const items: string[] = [];
      for (const line of lines.slice(1)) {
        const matched = BULLET_RE.exec(line);
        if (!matched) continue;
        const text = plain(matched[1]);
        if (text) items.push(text);
      }
      return { title, items: items.slice(0, 6) };
    })
    .filter((entry) => entry.title.length > 0 && entry.items.length > 0)
    .slice(0, Math.max(1, limit));
}
