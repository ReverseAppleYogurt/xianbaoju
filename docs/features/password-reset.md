# 找回密码（邮箱验证码重置）

## 入口

- 登录页密码 tab 的「忘记密码？」→ `/reset-password`（`src/app/(site)/login/page.tsx`）。
- 两步流程：`requestResetAction`（申请验证码）→ `resetPasswordAction`（验证码 + 新密码），均在 `src/app/(site)/reset-password/actions.ts`。
- 纯逻辑：`src/lib/{queries,mail,login-limits,session-token,pending-email,user-auth}.ts`。

## 命令

```powershell
npm test                       # 含 tests/reset-password.test.ts（用途隔离 / CAS / epoch / 源码断言）
npm run e2e                    # e2e/reset-password.spec.ts，读 e2e.db 的 reset 码，不依赖 SMTP
npm run smoke                  # /reset-password 必须为 200
npm run typecheck && npm run lint && npm run format:check
```

## 不变量（改动前必读）

1. `login_codes.purpose` 默认 `login`；重置码只能由 `consumeLoginCode(email, code, "reset")` 消费，登录码不能重置密码，反之亦然。
2. 发码/提交各自独立限流（IP、全站、邮箱、冷却），失败计数只在验证码错误后扣；先过图形码再扣发码配额，错图不能耗尽受害者邮箱额度。
3. 存在/不存在的邮箱都发同一封验证码信并走同一路径（连 SMTP 往返都不省），不靠时序枚举账号；真实邮箱只存签名 cookie `zh_reset_mail`（path=`/reset-password`），URL 只带掩码。
4. 配了 `SMTP_HOST` 必须真发 `sendPasswordResetCode()`；发信失败跳 `error=send`，绝不谎报已发送；`redirect()` 必须放在 `try` 外。
5. `resetUserPassword()` 用旧哈希 CAS 覆盖并递增 `users.auth_epoch`，随后 `invalidateResetCodes()` 作废该邮箱其余未消费重置码；`currentUser()` 要求会话 4 段且 epoch 与库一致，重置后旧 `zh_user` 立即失效。
6. 重置成功后不自动签会话，跳 `/login?mode=password&reset=1` 用新密码登录；第二步表单提供「验证码过期？重新获取」恢复入口。

## 已知坑

- 新增迁移必须追加版本（当前最新 v39），不要改已发布版本；`purpose` / `auth_epoch` 只在迁移里 ADD COLUMN，写进 `schema.ts` 会 duplicate column。
- 旧版 3 段 `zh_user` cookie 在升级后一律拒绝，用户需重新登录一次；这是吊销旧会话的预期代价。
- 未配 SMTP 时只有 `NODE_ENV=development` 且 `ALLOW_INSECURE_DEV=1` 才把重置码打到控制台，生产必须拒绝。
- 图形验证码一次性，失败回跳必须用 nonce 重挂载换图；不要复用登录页 `zh_pending_mail`（path=/login）承载重置邮箱。
- 发信验证不依赖外部容器：`tests/mail.test.ts` 内置最小 SMTP 服务端并广告 `AUTH PLAIN`，覆盖生产 `SMTP_USER` 认证路径下的「真发出主题/验证码、口令不入邮件正文/头、服务端 554 时抛错」；无需 Mailpit/Docker。
- 滥用监控：防枚举的代价是合法邮箱都会收到验证码信。服务端（bash，非 PowerShell）看 `docker compose logs --since 1h web 2>/dev/null | grep -c '\[reset\] 重置验证码邮件发送失败' || true` 与退信率（`grep -c` 零匹配返回 1，`|| true` 防止 `set -e` 误判）；若短时升高，先查 `reset-send:__global` 桶命中，必要时收紧 `checkResetSendLimit()` 的全局 40/h 或加域名门槛。
- 生产真机发信（2026-12-06）：在 `web-g` 容器以生产 `.env.local` 注入环境调用 `sendPasswordResetCode()`，SMTP 接受，证据 `artifacts/smtp-live-send-0ed3cfb.log`（收件人掩码）。该测试只发信、不写库；收件人查收主题「线报局重置密码验证码」、验证码 `000000` 的测试信即可确认最终送达。
