export type ThemeKey = "light-theme" | "dark-theme" | "work-theme";

export const THEMES: { key: ThemeKey; label: string }[] = [
  { key: "light-theme", label: "默 认" },
  { key: "dark-theme", label: "暗 黑" },
  { key: "work-theme", label: "上 班" },
];

const ALL = THEMES.map((t) => t.key);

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
  document.cookie = `theme=${theme};path=/;max-age=31536000;samesite=lax`;
}

export function currentTheme(): ThemeKey {
  if (typeof document === "undefined") return "light-theme";
  const found = ALL.find((t) => document.body.classList.contains(t));
  return (found as ThemeKey) ?? "light-theme";
}
