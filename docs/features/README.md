# Feature Map（功能地图）

用途：给 Agent 与人一份「按功能加载」的最小上下文，替代「整库扫描」。每份文档只写四类信息：**入口 → CLI/命令 → 不变量 → 已知坑**。

加载规则：

1. 先看本页定位功能，只读相关 1–2 份，不要全量读源码。
2. 改代码前先核对本文档的「不变量」；不变量被打破 = 回归，不是重构。
3. 文档与代码不一致时：以代码为准，并在同一次提交里修正本文档（这是园丁工作，不积压）。
4. 本文档里的行号是「写作时基线」的锚点，用于快速跳转；行号漂移不算错误，语义漂移才算。

当前版本：2026-12-31，锚点 commit 见 `git log -1`（提交本目录的那次）。

| 功能               | 文档                | 一句话                                                                                   |
| ------------------ | ------------------- | ---------------------------------------------------------------------------------------- |
| 首页列表           | `home.md`           | 零图单行 SSR、50 条/页、频道横栏、置顶优先                                               |
| 详情页             | `post-detail.md`    | 多图图集、CTA 按 provider+文案去重后多条渲染（首条 btn-primary/其余 btn-ghost，上限 3）、评论正文链接按槽位转链渲染、CSP nonce JSON-LD |
| 采集入库           | `ingest.md`         | 指纹去重、ensureDefaults 覆盖 config、cjx8 详情页已熔断、上游评论链接转链、自动轮询去重（默认关） |
| 联盟转链           | `affiliate.md`      | 三平台并行、provider 优先排序、/go 白名单跳转、/link 不透明跳转与频道页物料广告、评论链接独立表 comment_links |
| 后台               | `admin.md`          | Server Action + requireAdmin、IP 闸门、会话 epoch 吊销                                   |
| 活动页             | `huodong.md`        | 进行中活动即时上下线、official 筛选与标签、03:20 过期物理清理、大促活动自动同步（JD 日历/PDD 活动链/TB 人工会场，`auto-huodong:` 前缀幂等） |
| 用户内容围栏       | `content-guard.md`  | 保留名只卡名称；违法违规内容在服务端入口统一拦截                                         |
| 最划算榜与 QQ 日报 | `deal-rank.md`      | 24h 优惠比例降序；17:00 Qmsg 优先，失败/缺配置回退 OneBot；无凭证告警退出                |
| 最低价榜与 QQ 日报 | `low-price.md`      | 24h 券后价升序；19:00 把榜首标题+链接经自建 OneBot 推到 QQ 群                            |
| 用户足迹           | `footprints.md`     | 登录后查看最近浏览；复用 `read_marks`、按最近一次打开详情页倒序                          |
| 找回密码           | `password-reset.md` | 邮箱验证码按 purpose 隔离；CAS 改密并递增 epoch 吊销旧会话                               |
| 第三方登录         | `oauth-login.md`    | QQ/微博 OAuth 入口；state 一次性校验且 cookie path 一致；只绑平台 uid、复用 zh_user 会话 |
| 备份与恢复         | `backup.md`         | 每日在线备份保留 7 份；备份文件从创建起 0600；backup sidecar 不随蓝绿重建                |
| 推送策略           | `push-policy.md`    | 站点时区免打扰与跨零点窗口；0.82 相似度 + 价格差 >15% 不合并；通道/用户两层叠加           |
| 官方热榜           | `official-rank.md`  | 京东/淘宝/拼多多联盟官方榜单按佣金取 TOP3、转我方推广链发「官方热榜」频道，24h 过期、同商品同日不重发 |
| bot-shield         | `bot-shield.md`     | 行为层拦截伪装浏览器（缺 sec-fetch-mode 的 Chromium UA）与高频机器页面访问；放行组 UA/admin IP 恒豁免；off/observe/enforce 三态 |
| 防采集加固         | `anti-scrape.md`    | 服务器侧 nginx 限流（公开 API 1r/s、/search 6r/s）+ fail2ban 封禁链；robots 放行通道速率约束非封禁 |

不在本目录的内容：跨功能的工程规则（`docs/工程规范.md`）、踩坑记录（`docs/BUG经验录.md`）、交接索引（`docs/INDEX.md`）。机器可执行约束在 `constraints.json`，不要在这里重复抄写规则。

## 新增 Feature Map 的约定

- 文件名用英文小写 + 连字符，避免中文文件名的编码问题。
- 必含四段：`## 入口`、`## 命令`、`## 不变量（改动前必读）`、`## 已知坑`。
- 「不变量」必须可判定（给出会被破坏的具体现象或对应测试），不写「注意性能」这类无法验证的话。
- 新功能没有对应文档就提交，视为文档债，由评审打回。
- PR 模板与交付包必须勾选 Feature Map 同步项，未勾选视为文档债。
