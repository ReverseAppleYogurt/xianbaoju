/**
 * 「上班模式」返回条：**Server Component**。
 *
 * 2026-11-13 用户用两张截图澄清产品定义：上班主题应该保持站点正常外观
 * （信息流 / 导航 / 侧栏都在），而不是早先那个铺满视口的空白「新标签页」伪装层。
 * 所以这里只留一个右下角的低调返回入口，绝不遮挡内容；标签页标题 / 图标的
 * 无害化仍由 ThemeSwitcher 负责。
 *
 * 返回入口是真实链接，指向服务端 `/api/theme`：客户端 JS 正常时 ThemeSwitcher
 * 会 preventDefault 做即时切换；JS 没 hydrate / chunk 被缓存挡掉 / cookie 写失败时，
 * 浏览器跟链接走，由服务端改主题 cookie 再 303 回站内。
 * 这里刻意不用 `<form>`：实测该部署的 CSP 组合下 GET 表单提交被 Chrome 判定违反
 * `form-action`（`net::ERR_ABORTED` + console error），改用链接后稳定通过；
 * 「为什么同源表单会被拦」未深究，不下全称结论，只记录这一条实测。
 *
 * `next` 来自 proxy 注入的 `x-pathname`（而非客户端可伪造的头），退出后回到原页面；
 * 后台页不再被踢回首页。这里再做一次站内相对路径白名单，双保险。
 */
export default function WorkCurtain({ next = "/" }: { next?: string }) {
  const safe = /^\/(?!\/)[^\\\r\n\u0000-\u001f]*$/.test(next) ? next : "/";
  return (
    <div className="work-curtain">
      <a
        role="button"
        href={`/api/theme?next=${encodeURIComponent(safe)}`}
        className="work-exit"
        data-exit-work-mode
        aria-label="退出上班模式"
        title="退出上班模式（点击即可；Esc / ⌘⇧H / Ctrl+Shift+H）"
      >
        返回
        <kbd>Esc</kbd>
      </a>
    </div>
  );
}
