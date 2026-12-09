# 详情页（`/p/[id]`）

## 入口

- 路由：`src/app/(site)/p/[id]/page.tsx`（`dynamic = "force-dynamic"`，`:24`）
- 同目录：`actions.ts`（点赞/收藏等 Server Action）、`comment-form.tsx`、`loading.tsx`
- 详情页操作区只保留登录态服务端收藏（`toggleFavoriteAction` → `/favorites`），未登录点击跳转登录；原来的游客「标记兴趣」（`star-button.tsx`，写 localStorage）已移除，旧的本机星标不会自动迁移到收藏；外链直接用 `<a target="_blank" rel="nofollow ...">` 打开，已移除「即将离开本站」确认弹层。
- 登录用户打开详情页会调用 `markRead(user.id, post.id)` 写入浏览足迹（`/footprints`），游客不写；足迹写失败被 catch 掉，不影响正文渲染。详见 `footprints.md`。
- 数据：`src/lib/queries.ts` 的 `getPost`（`:226-258`）、`getComments`（`:260-268`）、`getRelated`、`isFavorited`
- 渲染：正文 `src/lib/html.ts` 的 `renderContent`（`:99-111`）、`renderInline`（`:119-135`）；图集 `src/components/post-gallery.tsx`（客户端灯箱）

## 命令

```bash
npm run smoke                                  # 覆盖 /p/<id> 200 与关键元素
npm test -- tests/post-images.test.ts          # 图集抽取/过滤纯函数
npm test -- tests/golden-snapshot.test.ts      # 图集与短链解析黄金快照
npm run e2e                                    # 详情页交互（灯箱、评论）
```

## 不变量（改动前必读）

1. **图集 SQL 固定**：`WHERE post_id = ? AND status = 'ok' ORDER BY sort ASC, id ASC LIMIT 9`（`queries.ts:242-247`），取回后还要过 `isStorableImage`（`:248`）。
2. **老帖回退只有一个分支**：`post_images` 为空时回退 `posts.image` 成单元素图集，且必须同样过 `isStorableImage`（`:249-256`）。历史上 `posts.image` 是绕过 `post_images` 校验的旁路，别重新打开它。
3. **只渲染 `links[0]` 作为主按钮**（`page.tsx:131-132`、`:264-273`），其余链接在 `links.slice(1)`（`:286-295`）。因此 `getPost` 必须让 `provider <> ''` 的转链行排最前（`queries.ts:238`），否则转链按钮在页面上永远不可见。
4. **正文安全模型是「纯文本入参 + 全量转义 + 白名单 URL」**（`html.ts:52-62`、`:119-135`），不是 DOMPurify。不要改成直接塞 HTML。
5. **两组 JSON-LD（Article + BreadcrumbList）与所有内联 `<script>` 必须带 `nonce`**（`page.tsx:149-196`、`:200-204`），非安全序列化会触发 CSP 拒绝并让富媒体结果消失。
6. **评论上限 200 条**（`getComments` 默认 `limit = 200`，`:260`），取回后 `reverse()` 保证「旧在上」。
7. 软 404：`status != 'published'` 的帖子返回 `noindex,follow` 元信息而不是 500（`page.tsx:60-64`）。
8. 灯箱切图必须循环：末张的下一张回第一张，首张的上一张回末张；底部按钮、舞台左右空白点击与左右方向键共用同一组回调，切图后缩放和位移复位，拖动图片后的 click 不得误切图。
9. **尾部 `@` / `@昵称` 由 `stripShopMention`（`src/lib/jd-union-pure.ts`）统一截断**：渲染（`renderInline`）、淘系/拼多多入库解析、`stripTrackingParams` 共用同一份判定，只在商品/短链 host 上截断且要求 `@` 前是 ID/token；`?x=a@b` 这类查询中间的 `@` 必须保留。

## 已知坑

- **评论可能为空且属预期**：cjx8 详情页回访已按决策熔断（`src/lib/cjx8-comment-sync.ts:59`，`CJX8_DETAIL_FETCH_DISABLED=1`），采集时也不再同步（`src/lib/ingest.ts:311`、`:324-332` 打 `cjx8_comment_sync_skipped`）。不要把它当 bug 去「修」成抓 HTML 或加 cron。
- 图集只收 https：http 图床会在入库时被丢弃（`src/lib/post-images.ts:72-90`）。上游换域名后「图没了」先查这里再看代理。
- 搜狗/豆瓣代理图会被解包成内层原图（`post-images.ts:39-70`）；内层是 http 时退回外层 https 代理地址，不是丢弃。
- `queries.ts:233` 注释里写的 `page.tsx:75` 是过期行号，实际渲染点在 `page.tsx:131-132`。
- 灯箱支持滚轮缩放（1–4 倍）、指针拖拽与循环切图（`post-gallery.tsx`），改 `overflow` 锁时要成对释放，否则整页无法滚动；点图片两侧空白切图依赖舞台的 `click`，拖拽超过 4px 时须抑制这次 click。灯箱 `z-index: 2100` 必须高于 sticky 顶栏(100) 与上班模式退出条(2000)，否则右上关闭按钮会被盖住点不到。
