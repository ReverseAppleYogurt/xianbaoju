export type ThemeKey = "light-theme" | "dark-theme" | "work-theme";

export const THEMES: { key: ThemeKey; label: string }[] = [
  { key: "light-theme", label: "默 认" },
  { key: "dark-theme", label: "暗 黑" },
  { key: "work-theme", label: "上 班" },
];

const ALL = THEMES.map((t) => t.key);
const COOKIE_KEY = "theme";
const COOKIE_MAX_AGE = 31536000;

/** 主题的唯一广播通道：所有调用方只走 applyTheme，UI 订阅它同步状态 */
export const THEME_CHANGE_EVENT = "zhxb:themechange";

function isTheme(value: string | null | undefined): value is ThemeKey {
  return !!value && (ALL as string[]).includes(value);
}

/** 从 cookie 读主题；第三方 iframe 等场景读 document.cookie 会抛，静默降级。 */
function readThemeCookie(): ThemeKey | null {
  if (typeof document === "undefined") return null;
  try {
    const raw = document.cookie
      .split(";")
      .map((part) => part.trim())
      .find((part) => part.startsWith(`${COOKIE_KEY}=`));
    const value = raw?.slice(COOKIE_KEY.length + 1);
    return isTheme(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * 只负责三份 DOM/持久化状态的同步，返回「cookie 是否真的写进去了」。
 * 标题 / favicon 的伪装交给 ThemeSwitcher 用 React 渲染，避免和 Next 的 metadata 抢 document.title。
 *
 * `body.className` 由 React 托管，后续提交可能把它改回 SSR 值；所以额外写一份
 * `html[data-theme]`（由 layout 的非托管引导脚本初始化，React 不渲染该属性），
 * CSS 与 currentTheme 都以它为主要依据。
 * cookie 可能被隐私策略静默拒绝（不抛异常），此时返回 false，调用方必须
 * 放行 `/api/theme` 的服务端兜底，否则刷新后又被打回伪装。
 */
export function applyTheme(theme: ThemeKey): boolean {
  if (typeof document === "undefined") return false;
  const body = document.body;
  body.classList.remove(...ALL);
  body.classList.add(theme);
  // html 的 class 与 data-theme 都由 React 不托管的引导脚本初始化：现有
  // .dark-theme / .light-theme 变量块无需改选择器，也能拿到同一份非托管真值。
  // 用 classList 增量更新，避免抹掉框架/扩展往 <html> 上加的其它类。
  const html = document.documentElement;
  html.classList.remove(...ALL);
  html.classList.add(theme);
  html.dataset.theme = theme;

  let persisted = false;
  try {
    document.cookie = `${COOKIE_KEY}=${theme};path=/;max-age=${COOKIE_MAX_AGE};samesite=lax`;
    persisted = readThemeCookie() === theme;
  } catch {
    // 写不进去时不抛：DOM 状态仍要更新，广播仍要发，持久化交给服务端兜底
  }
  window.dispatchEvent(new CustomEvent(THEME_CHANGE_EVENT, { detail: theme }));
  return persisted;
}

/**
 * 主题真值按「html[data-theme] → cookie → body class」取值。
 * html 属性由 React 不托管的引导脚本初始化，每标签页独立，不会被 className 提交覆盖；
 * cookie 跨标签共享，只能作为刷新/SSR 的次级真值；body class 只作最后兜底。
 */
export function currentTheme(): ThemeKey {
  if (typeof document === "undefined") return "light-theme";
  const fromHtml = document.documentElement.dataset.theme;
  if (isTheme(fromHtml)) return fromHtml;
  const fromCookie = readThemeCookie();
  if (fromCookie) return fromCookie;
  const fromBody = ALL.find((t) => document.body.classList.contains(t));
  return fromBody ?? "light-theme";
}
