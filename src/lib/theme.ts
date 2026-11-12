export type ThemeKey = "light-theme" | "dark-theme" | "work-theme";

export const THEMES: { key: ThemeKey; label: string }[] = [
  { key: "light-theme", label: "默 认" },
  { key: "dark-theme", label: "暗 黑" },
  { key: "work-theme", label: "上 班" },
];

const ALL = THEMES.map((t) => t.key);

/** 主题的唯一广播通道：所有调用方只走 applyTheme，UI 订阅它同步状态 */
export const THEME_CHANGE_EVENT = "zhxb:themechange";

/**
 * 只负责 <body> 类名与持久化。
 * 标题 / favicon 的伪装交给 ThemeSwitcher 用 React 渲染 <title>/<link>，
 * 避免和 Next 的 metadata 抢 document.title（之前会被 React 提交时覆盖回去）。
 */
export function applyTheme(theme: ThemeKey) {
  if (typeof document === "undefined") return;
  const body = document.body;
  body.classList.remove(...ALL);
  body.classList.add(theme);
  // SSR 只认 cookie；写不进去就等于「刷新后又被打回伪装」，所以必须同步落盘。
  document.cookie = `theme=${theme};path=/;max-age=31536000;samesite=lax`;
  window.dispatchEvent(new CustomEvent(THEME_CHANGE_EVENT, { detail: theme }));
}

export function currentTheme(): ThemeKey {
  if (typeof document === "undefined") return "light-theme";
  const found = ALL.find((t) => document.body.classList.contains(t));
  return (found as ThemeKey) ?? "light-theme";
}
