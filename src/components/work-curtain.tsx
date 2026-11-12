/**
 * 「上班模式」伪装层：**Server Component**。
 *
 * 退出入口是真实链接，指向服务端 `/api/theme`：客户端 JS 正常时 ThemeSwitcher
 * 会 preventDefault 做即时切换；JS 没 hydrate / chunk 被缓存挡掉 / cookie 写失败时，
 * 浏览器直接跟链接走，由服务端改主题 cookie 再 303 回站内。
 * 这里刻意不用 `<form>`：实测该部署的 CSP 组合下 GET 表单提交被 Chrome 判定违反
 * `form-action`（`net::ERR_ABORTED` + console error，日志见 artifacts），改用链接后稳定通过；
 * 「为什么同源表单会被拦」未深究，不下全称结论，只记录这一条实测。
 *
 * 遮罩一旦显示就盖住顶栏（含主题菜单），它是用户唯一能看到的界面，
 * 所以退出入口必须自身可见、可聚焦、可被辅助技术读到：装饰性元素单独
 * `aria-hidden`，容器不再整体隐藏，控件保留明确的 aria-label。
 * `role="button"` 是为了让既有 E2E / 辅助技术仍按「按钮」语义找到它。
 */
export default function WorkCurtain() {
  return (
    <div className="work-curtain">
      <div className="fake-logo" aria-hidden="true">
        线报局
      </div>
      <div className="fake-search" aria-hidden="true">
        搜索或输入网址
      </div>
      <div className="fake-tiles" aria-hidden="true">
        {["文档", "邮箱", "日历", "云盘", "会议", "表格"].map((name) => (
          <div className="fake-tile" key={name}>
            <i>{name.slice(0, 1)}</i>
            {name}
          </div>
        ))}
      </div>
      <a
        role="button"
        href="/api/theme?next=%2F"
        className="work-exit"
        data-exit-work-mode
        aria-label="退出上班模式"
        title="退出上班模式（点击即可；Esc / ⌘⇧H / Ctrl+Shift+H）"
      >
        退出上班模式
        <kbd>Esc</kbd>
      </a>
    </div>
  );
}
