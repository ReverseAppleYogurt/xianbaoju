# 用户内容围栏（content-guard）

## 入口

- 单一真源：`src/lib/content-guard.ts`
  - `findReservedNameProblem()`：账号昵称/展示名称的保留字（线报局、线报、仙宝聚、仙宝局、线报酷、xianbaoju 等）。
  - `findContentProblem()`：违法违规内容的通用围栏，命中后只返回统一提示，不回显命中词。
  - `findNameProblem()`：名称字段同时过保留字与内容围栏。
- 已接线写入口：
  - 注册 `registerAction`、邮箱验证码登录建号 `verifyCodeAction`（`src/app/(site)/login/actions.ts`）。
  - 评论昵称/正文 `addCommentAction`（`src/app/(site)/p/[id]/actions.ts`）。
  - 反馈正文/联系方式 `submitFeedbackAction`（`src/app/(site)/feedback/actions.ts`）。
  - 推送关键词 `addPushRuleAction`（`src/app/(site)/settings/notify/actions.ts`）。
  - 后台线报标题/正文/平台、频道名/分组、来源名、广告标题/描述（`src/app/admin/actions.ts`）。
  - 外部导入的来源名/平台与单条标题、描述、分类、平台、链接（`src/app/api/import/route.ts`，命中项跳过，不影响整批）。

## 命令

```bash
npm test -- --test-name-pattern="内容围栏|保留名"
npm run verify:constraints
npm run format:check && npm run lint && npm run typecheck
```

`tests/content-guard.test.ts` 同时做纯函数用例与「写入口必须 import/调用围栏」的源码接线检查。

## 不变量（改动前必读）

- 保留字只作用于名称类字段；线报正文、频道默认分组「其他线报」等业务词不得被保留字规则拦掉。
- 围栏只在服务端入口生效，前端提示只是体验优化，不能替代服务端校验。
- 归一化只用于比对，不改写入库原文；分隔符、全角、繁体形近字、`\p{Cf}`/`\p{M}` 不可见字符和 `x1anba0ju` 这类 leet 写法必须仍能命中。
- 导入内容必须先 `stripTags()` 再过围栏，否则 `<a>` 插在词中间就能绕过。
- 拦截提示统一且不回显命中词，避免变成探测违规词库的接口。
- 围栏上线前已存在的账号仍可登录；只在**新建账号**路径拒绝保留名，避免把存量用户锁在门外。
- 新增用户可写文本字段时，必须同步在对应 Server Action / Route Handler 接入并补接线断言。

## 已知坑

- 内容词库是**高置信短名单**：直接违法类（毒品/武器/卖淫/隐私交易/雇凶等）永不豁免；只有赌博、杀猪盘、歧视等语境敏感模式才允许在举报/反诈/科普文案中放行，且出现开户、投注、代理、送彩金、联系方式等行动号召仍拦截。
- 裸「注册」不算行动号召（反诈科普常见「注册陷阱/风险」），只有「注册送/注册领/注册即送」算促销；因此「警惕赌博网站注册陷阱」「举报赌博网站注册」正常放行；只有同时命中开户、投注、代理、平台推广等敏感模式并带行动号召才拦。这是产品明确选择：不误伤纯反诈科普，也不靠白名单枚举谐音联系方式。
- 这不是完整法律合规引擎：广告法极限词、版权投诉、实名与未成年人保护等仍需产品与人审规则，不能靠本模块替代。
- 命中项只本地拒绝，不累计用户信用分、不上报第三方；需要账号级处置时另做审计与申诉流程。
