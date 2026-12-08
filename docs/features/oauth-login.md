# 第三方登录（QQ / 微博）

## 入口

- 登录页：`src/app/(site)/login/page.tsx`，凭证齐全时渲染「QQ 登录」「微博登录」按钮（文案注明扫码 / 账号密码在平台授权页完成）。
- 发起：`src/app/api/auth/[provider]/start/route.ts`，生成一次性 state 并 302 到平台授权页。
- 回调：`src/app/api/auth/[provider]/callback/route.ts`，校验 state → 换 token → 取平台 uid → 绑定或建号 → 写 `zh_user`。
- 纯逻辑：`src/lib/oauth-config.ts`（配置）、`oauth-state.ts`（state）、`oauth-identity.ts`（uid/邮箱/昵称）、`oauth-profile.ts`（平台响应解析）。
- 数据层：`src/lib/queries.ts` 的 `findOAuthBinding` / `createOAuthBinding`；表 `user_oauth` 由迁移 v40 建立。
- 服务端 env：`NEXT_PUBLIC_SITE_URL`、`QQ_APPID`、`QQ_APPKEY`、`WEIBO_APPKEY`、`WEIBO_APPSECRET`、`USER_SECRET`。密钥一律不进 `NEXT_PUBLIC_*`。

## 命令

```bash
npm test -- tests/oauth-login.test.ts   # 配置/state/身份/响应解析与源码接线断言
npm run typecheck && npm run lint
npx playwright test --project=desktop e2e/oauth.spec.ts
```

申请流程与凭证准备见对外说明；本功能不需要额外 CLI。

## 不变量（改动前必读）

1. 任一平台缺 `clientId/clientSecret` 或 `NEXT_PUBLIC_SITE_URL` 非法时，`resolveOAuthConfig` 返回 null：登录页不渲染该入口，`start`/`callback` 直接 404，不暴露半成品。
2. state 是 `base64url(JSON) + HMAC(USER_SECRET)`，10 分钟有效、回调一次性删除 cookie；`next` 必须站内绝对路径（`safeNext`）。state 失效一律回 `/login?error=oauth_state`。cookie 写入/删除必须共用 `OAUTH_STATE_COOKIE_PATH="/api/auth"`；只传 cookie 名会留下原 path 的 state，造成重放。
3. 只存 `provider + provider_uid + user_id`，**不存 access_token / 平台密码**；`users.email` 用不可猜测的 `@oauth.local` 合成地址满足 NOT NULL UNIQUE。
4. 回调成功必须复用 `setUserCookie(userId)`，沿用 `users.auth_epoch` 吊销语义；不得另造会话 cookie。
5. 回调地址由站点根地址生成 `${SITE_URL}/api/auth/<provider>/callback`，与控制台配置必须逐字一致（含协议头）。
6. 平台昵称由平台签发，不是本站注册名：空值才回落中性昵称（QQ 用户 / 微博用户）；命中保留字/违规词时不丢弃昵称，改为追加平台标记（如「线报局（微博）」），既保留平台身份、又避免与本站官方身份混淆，且不阻断登录。
7. 并发同一 uid 的回调只允许一条绑定插入成功；失败方必须重查绑定，不能新建第二个账号。
8. 资料接口只负责取昵称：请求失败或返回 200 + 错误体（如未审核应用的 21321）时，用 `profileIssue` 记分类日志后继续用中性名建号/登录，绝不因为拿不到昵称把已到手的 uid 一起丢掉。
9. 微博昵称优先 `screen_name`，缺失时回落 `name`；解析前剥 BOM。已有绑定且本次拿到可用昵称（`oauthNameCandidate` 非 null）时刷新 `users.nickname`，中性回落名不覆盖用户已有昵称。
10. `users.email` 的 `oauth-<provider>-<hash>@oauth.local` 是占位地址，页面一律用 `displayAccountLabel()` 展示成「微博登录 / QQ 登录」，不得直接渲染原值；第三方账号删除确认改认「删除」二字。

## 已知坑

- QQ token 接口返回 **form 串**（`access_token=...`），`/me` 返回 **JSONP**（`callback({...})`）；微博 token 返回 JSON 且自带 `uid`。解析不能共用一套。
- QQ 取资料必须传官方参数 `oauth_consumer_key`（即 APPID）与 `openid`，不能用 OAuth2 通用的 `client_id` / `uid`（平台会忽略，昵称回落默认值）；微博资料接口字段是 `screen_name`（部分返回只有 `name`），QQ 是 `nickname`。
- 未审核的微博应用调 `users/show.json` 会被整块拒绝（`error_code=21321 applications over the unaudited use restrictions`），此时昵称只能是中性名；审核通过后再登录一次即自动补齐（登录成功本身不依赖资料接口）。
- 顶层跳转不受 CSP `connect-src 'self'` 限制，但前端 `fetch` 到平台域名会被拦；换 token 必须走服务端 Route Handler。
- 反代下 `req.url` 可能是 `http://0.0.0.0:3000`；回调成功/失败跳转都用 `new URL(config.redirectUri).origin` 作为公开站点根，禁止用 `req.url` 拼对外 Location。
- `users.email` 是 NOT NULL UNIQUE，不能在 schema.ts 里给 users 直接加 `openid` 列；老库靠迁移补列，重复定义会 duplicate column。
- 未配置凭证时 E2E 环境不应看到 `.oauth-login`；若看到，说明本地注入了真实凭证，测试需隔离 env。
