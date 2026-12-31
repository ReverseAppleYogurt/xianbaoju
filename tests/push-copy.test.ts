/**
 * 推送 UI 文案 / 偏好回显接口 / 客户端订阅探测的源码契约测试。
 *
 * 只读文件源码 + 纯逻辑解析，不联网、不写库、不改信任根；
 * 挂载到 tests/migrations-expiry.test.ts 让 npm test 实际执行。
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel: string) => fs.readFileSync(path.join(root, rel), "utf8");
/** 折叠空白，避免 Prettier 换行导致中文文案断言抖动 */
const compactOf = (src: string) => src.replace(/\s+/g, "");

const PUSH_PAGE = "src/app/(site)/push/page.tsx";
const HELP_PAGE = "src/app/(site)/help/page.tsx";
const NOTIFY_PAGE = "src/app/(site)/settings/notify/page.tsx";
const ADMIN_PUSH = "src/app/admin/(protected)/push/page.tsx";
const PREFERENCES = "src/components/push-preferences.tsx";
const OPT_IN = "src/components/push-opt-in.tsx";
const PREFERENCES_ROUTE = "src/app/api/push/preferences/route.ts";

test("/push：钉钉/飞书加签与 @所有人现行口径，过期宣称已移除", () => {
  const page = read(PUSH_PAGE);
  const compact = compactOf(page);

  // 过期宣称（钉钉未实现加签 / 飞书别选签名校验 / @所有人 未做 / 后台改自建地址 / 联系站长清理）
  for (const stale of [
    "暂未实现",
    "别选签名校验",
    "未实现签名校验",
    "改成自建地址",
    "联系站长清理",
  ]) {
    assert.equal(page.includes(stale), false, `/push 不应再出现过期文案：${stale}`);
  }

  // 现行能力：钉钉/飞书 secret 加签、atAll @所有人、企业微信仅 webhook
  assert.ok(page.includes("secret"), "说明钉钉/飞书 secret 加签");
  assert.ok(page.includes("atAll"), "说明 atAll @所有人");
  assert.ok(page.includes("trim"), "说明 secret 空白值经 trim 判空");
  assert.match(page, /钉钉[^"]*secret[^"]*加签|支持 secret 加签/);
  assert.ok(compact.includes("企业微信仅支持webhookkey"), "说明企业微信仅支持 webhook key");
  assert.ok(compact.includes("不支持加签与@所有人"), "企业微信明确不支持加签与 @所有人");
  assert.ok(compact.includes("Bark/ntfy如需自建地址"), "自建地址改为重新添加通道口径");
  assert.ok(compact.includes("内网/回环地址会被拒绝"), "自建地址需公网可访问");
  assert.ok(compact.includes("失效订阅会在发送失败时由系统自动清理"), "失效订阅自动清理口径");

  // 免打扰 / 合并窗口口径
  assert.ok(compact.includes("静默跳过的线报不产生成功推送记录"), "静默跳过不记成功推送记录");
  assert.ok(compact.includes("测试必达"), "后台测试不受免打扰/合并限制");
  assert.ok(compact.includes("0–3600"), "说明 mergeWindowSec 范围");
});

test("/push：通道配置示例 JSON 字段类型正确（纯逻辑解析）", () => {
  const page = read(PUSH_PAGE);
  const examples = [...page.matchAll(/json:\s*'(\{[^']+\})'/g)].map(
    (m) => JSON.parse(m[1]) as Record<string, unknown>
  );
  assert.ok(examples.length >= 3, "应至少给出 3 个 config 示例");

  for (const cfg of examples) {
    if ("channelSlug" in cfg) assert.equal(typeof cfg.channelSlug, "string");
    if ("keywords" in cfg) assert.equal(typeof cfg.keywords, "string");
    if ("minPrice" in cfg) {
      assert.equal(typeof cfg.minPrice, "number");
      assert.ok(Number.isFinite(cfg.minPrice as number) && (cfg.minPrice as number) >= 0);
    }
    if ("secret" in cfg) assert.equal(typeof cfg.secret, "string");
    if ("atAll" in cfg) assert.equal(typeof cfg.atAll, "boolean");
    if ("quietStart" in cfg || "quietEnd" in cfg) {
      assert.equal(typeof cfg.quietStart, "string");
      assert.equal(typeof cfg.quietEnd, "string");
      assert.match(cfg.quietStart as string, /^\d{2}:\d{2}$/);
      assert.match(cfg.quietEnd as string, /^\d{2}:\d{2}$/);
    }
    if ("mergeWindowSec" in cfg) {
      assert.equal(typeof cfg.mergeWindowSec, "number");
      const sec = cfg.mergeWindowSec as number;
      assert.ok(
        Number.isInteger(sec) && sec >= 0 && sec <= 3600,
        "mergeWindowSec 必须 0–3600 整数"
      );
    }
  }

  const joined = examples.map((cfg) => Object.keys(cfg)).flat();
  for (const key of [
    "channelSlug",
    "keywords",
    "minPrice",
    "quietStart",
    "quietEnd",
    "mergeWindowSec",
    "secret",
    "atAll",
  ]) {
    assert.ok(joined.includes(key), `示例 JSON 应覆盖字段 ${key}`);
  }
});

test("/push：保留 6 卡片 id 顺序与既有锁定文案", () => {
  const page = read(PUSH_PAGE);
  const compact = compactOf(page);
  assert.match(page, /确认邮件/);
  assert.ok(compact.includes("不足8条用最新线报补齐"), "保留每日精选邮件补齐口径");
  assert.match(page, /站长在后台启用 Web Push/);
  assert.ok(compact.includes("quietStart"), "页面应说明 quietStart 免打扰配置");

  const ids = [...page.matchAll(/^\s*id: "([a-z]+)",$/gm)].map((m) => m[1]);
  assert.deepEqual(ids, ["webpush", "bark", "ntfy", "dingtalk", "feishu", "wecom"]);
});

test("帮助与设置页：规则为「或」关系，静默需暂停全部规则（旧误导句已移除）", () => {
  const help = read(HELP_PAGE);
  const helpCompact = compactOf(help);
  assert.ok(help.includes("「或」"), "help 说明多条规则是「或」关系");
  assert.ok(helpCompact.includes("暂停全部规则"), "help 说明需暂停全部规则才静默");
  assert.equal(help.includes("点规则右侧「暂停」才是静默"), false, "help 不再声称暂停单条即静默");
  assert.equal(help.includes("想暂时不收请点规则右侧「暂停」"), false, "help FAQ 不再误导单条暂停");
  assert.ok(helpCompact.includes("测试必达"), "help 说明后台测试不受限制");
  assert.ok(helpCompact.includes("静默跳过的线报不产生成功推送记录"), "help 说明静默跳过不记记录");

  const notify = read(NOTIFY_PAGE);
  const notifyCompact = compactOf(notify);
  assert.ok(notify.includes("「或」"), "设置页说明多条规则是「或」关系");
  assert.ok(notifyCompact.includes("暂停全部规则"), "设置页说明需暂停全部规则才静默");
  assert.equal(
    notify.includes("想暂停请点规则右侧的「暂停」"),
    false,
    "设置页移除单条暂停即静默旧文案"
  );
  assert.ok(notifyCompact.includes("删掉最后一条规则会恢复全量接收"), "说明删光规则会恢复全量");
  assert.ok(notifyCompact.includes("测试必达"), "设置页说明后台测试不受限制");
});

test("settings/notify：ERRORS 含 pref/pref-missing/pref-owner 精确映射，保留 VAPID 顺序与组件挂载", () => {
  const page = read(NOTIFY_PAGE);
  const block = /const ERRORS: Record<string, string> = \{([\s\S]*?)\n\};/.exec(page)?.[1] ?? "";
  assert.ok(block, "缺少 ERRORS 映射");
  const entries = Object.fromEntries(
    [...block.matchAll(/"?([a-z-]+)"?:\s*"([^"]+)"/g)].map((m) => [m[1], m[2]])
  );
  assert.equal(
    entries["pref-missing"],
    "当前浏览器订阅未登记或已失效，请先重新开启浏览器推送后再设置"
  );
  assert.equal(entries["pref-owner"], "该订阅已绑定其他账号，请用原账号登录后再修改");
  assert.match(entries.pref ?? "", /开始与结束需同时填写且不能相同/);
  assert.match(entries.pref ?? "", /0–3600\s*秒/);

  assert.ok(
    page.includes("process.env.VAPID_PUBLIC_KEY || process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY"),
    "VAPID 公钥取值顺序不可变"
  );
  assert.ok(page.includes("<PushPreferences />"), "保留偏好组件挂载");
  const compact = compactOf(page);
  assert.ok(compact.includes("钉钉/飞书支持secret加签"), "其他通道说明钉钉/飞书加签能力");
  assert.ok(compact.includes("企业微信仅支持webhookkey"), "其他通道说明企业微信仅 webhook");
});

test("push-preferences.tsx：getRegistration 探测 + 偏好回显 + 受控表单 + 动态合并选项", () => {
  const comp = read(PREFERENCES);
  assert.match(comp, /"use client"/);
  assert.ok(comp.includes("getRegistration()"), "必须用 getRegistration 探测已有订阅");
  assert.doesNotMatch(comp, /\.ready\b/, "不得使用 .ready（未注册 SW 会永久 pending）");
  assert.doesNotMatch(comp, /serviceWorker\.ready/);
  assert.ok(comp.includes("pushManager.getSubscription()"), "保留 getSubscription 调用");
  assert.ok(comp.includes("/api/push/preferences?endpoint="), "请求偏好回显接口");
  assert.ok(comp.includes("encodeURIComponent("), "endpoint 必须编码");
  assert.ok(comp.includes("exists"), "处理 exists 字段");
  assert.match(comp, /exists\s*!==\s*true/);

  // 提示文案
  assert.ok(comp.includes("正在读取本机订阅…"), "加载完成前显示读取中");
  assert.ok(comp.includes("先开启浏览器推送后可设置"), "确实无订阅才提示先开启");
  assert.ok(
    comp.includes("当前浏览器订阅尚未在服务端登记，请先在上方重新开启浏览器推送，再设置偏好"),
    "exists=false 提示先重新开启推送"
  );
  assert.ok(comp.includes("该订阅已绑定其他账号，请用原账号登录后修改"), "403 提示归属他人");
  assert.ok(comp.includes("读取偏好失败，请刷新重试"), "失败提示");

  // 受控表单
  assert.ok(comp.includes('name="quietStart"'));
  assert.ok(comp.includes('name="quietEnd"'));
  assert.ok(comp.includes('name="mergeWindowSec"'));
  assert.ok(comp.includes('id="quiet-start"'));
  assert.ok(comp.includes('id="quiet-end"'));
  assert.ok(comp.includes('id="merge-window"'));
  assert.ok(comp.includes('name="endpoint"'));
  assert.ok(comp.includes("保存推送偏好"));
  assert.ok(comp.includes("value={quietStart}"), "quietStart 受控");
  assert.ok(comp.includes("value={quietEnd}"), "quietEnd 受控");
  assert.ok(comp.includes("value={mergeWindowSec}"), "mergeWindowSec 受控");
  assert.ok(comp.includes("value={endpoint}"), "hidden endpoint 受控");
  assert.ok((comp.match(/onChange=/g) ?? []).length >= 3, "三个输入都应绑定 onChange");

  // 合并窗口选项：0/300/600/900/1800/3600 + 动态补项
  for (const value of [
    'value: "0"',
    'value: "300"',
    'value: "600"',
    'value: "900"',
    'value: "1800"',
    'value: "3600"',
  ]) {
    assert.ok(comp.includes(value), `缺少合并窗口选项 ${value}`);
  }
  assert.match(comp, /MERGE_WINDOWS\.some\(/, "需检测服务端返回值是否在选项里");
  assert.ok(comp.includes("`${mergeWindowSec} 秒`"), "选项表外的历史值需动态补一项回显");

  // SSR 安全（push-policy.test.ts 既有断言口径）
  const effectAt = comp.indexOf("useEffect(");
  assert.ok(effectAt > 0);
  assert.equal(comp.slice(0, effectAt).includes("window"), false);
});

test("api/push/preferences/route.ts：GET 只读回显 prefs，归属校验 + no-store + 限流", () => {
  const route = read(PREFERENCES_ROUTE);
  assert.match(route, /export const dynamic = "force-dynamic"/);
  assert.match(route, /export async function GET\(req: NextRequest\)/);
  assert.ok(route.includes("isAllowedPushSubscriptionEndpoint("), "校验 endpoint 白名单");
  assert.ok(route.includes("getPushSubscriptions("), "读取订阅表");
  assert.ok(
    route.includes("row.user_id > 0 && row.user_id !== (user?.id ?? 0)"),
    "归属他人必须 403"
  );
  assert.ok(route.includes("Cache-Control"), "所有响应带 Cache-Control");
  assert.ok(route.includes("no-store"));
  assert.ok(route.includes("exists: false"), "未登记时 exists=false");
  assert.ok(route.includes("normalizeMergeWindow("), "mergeWindowSec 归一化");
  assert.ok(route.includes("push-pref-get:"), "独立限流桶");
  assert.ok(route.includes("300") && route.includes("60") && route.includes("60_000"));
  assert.ok(route.includes("Retry-After"), "429 带 Retry-After");
  assert.ok(route.includes('req.nextUrl.searchParams.get("endpoint")'));

  // 响应只允许 prefs，不得把密钥材料写回或整行展开
  assert.equal(route.includes("p256dh"), false, "响应不得包含 p256dh");
  assert.doesNotMatch(route, /row\.auth\b/, "响应不得包含 auth 密钥");
  assert.doesNotMatch(route, /["']auth["']/, "响应 JSON 不得出现 auth 字段");
  assert.doesNotMatch(route, /["']p256dh["']/, "响应 JSON 不得出现 p256dh 字段");
  assert.doesNotMatch(route, /\.\.\.row\b/, "不得整行展开订阅记录");
  assert.ok(route.includes("quietStart: row.quiet_start"), "只回 quietStart");
  assert.ok(route.includes("quietEnd: row.quiet_end"), "只回 quietEnd");
  assert.ok(route.includes("mergeWindowSec,"), "只回 mergeWindowSec");
});

test("admin/push：占位符按类型取 map、语病修复、能力说明与 VAPID 顺序保留", () => {
  const page = read(ADMIN_PUSH);
  const compact = compactOf(page);
  assert.equal(page.includes("placeholder={PLACEHOLDER.bark}"), false, "不得硬编码 bark 占位符");
  assert.ok(page.includes("PLACEHOLDER["), "按类型从 PLACEHOLDER map 取占位");
  assert.equal(page.includes("支持下按频道"), false, "修复「支持下按频道」语病");
  assert.ok(compact.includes("支持按频道、关键词、最低价格过滤"), "标题副文案通顺");
  assert.ok(page.includes("secret"), "说明 secret 加签");
  assert.ok(page.includes("atAll"), "说明 atAll @所有人");
  assert.ok(compact.includes("企业微信仅支持webhookkey"), "说明企业微信仅 webhook");
  assert.ok(compact.includes("不支持加签与@所有人"));
  assert.ok(compact.includes("自建地址仅Bark/ntfy支持"), "说明自建地址仅 Bark/ntfy");
  assert.ok(compact.includes("内网/回环地址会被拒绝"));
  assert.ok(compact.includes("0–3600"), "说明 mergeWindowSec 范围");
  assert.ok(
    page.includes("process.env.VAPID_PUBLIC_KEY || process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY"),
    "保留 VAPID 公钥同序取值"
  );
  assert.equal(
    page.includes("process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY || process.env.VAPID_PUBLIC_KEY"),
    false
  );
  // 启停 / 测试 / 删除表单与既有结果展示保留
  for (const anchor of [
    "addPushChannelAction",
    "testPushAction",
    "togglePushAction",
    "deletePushAction",
    "测试结果：{sp.msg}",
  ]) {
    assert.ok(page.includes(anchor), `应保留 ${anchor}`);
  }
});

test("push-opt-in.tsx：挂载探测已有订阅、res.ok 检查、无 .ready、SSR 安全", () => {
  const comp = read(OPT_IN);
  assert.match(comp, /"use client"/);
  assert.ok(
    comp.includes("navigator.serviceWorker.getRegistration()"),
    "挂载用 getRegistration 探测"
  );
  assert.doesNotMatch(comp, /\.ready\b/, "不得使用 .ready（会卡死）");
  assert.doesNotMatch(comp, /serviceWorker\.ready/);
  assert.ok((comp.match(/res\.ok/g) ?? []).length >= 3, "挂载重报 / 开启 / 关闭都要检查 res.ok");
  assert.ok(comp.includes("订阅已保存在本机，但同步到服务端失败，请稍后重试"), "订阅同步失败提示");
  assert.ok(comp.includes("已开启浏览器推送"), "已订阅时展示已开启状态");
  assert.ok(comp.includes("reportedEndpoint"), "同一 endpoint 重报去重");
  assert.ok(comp.includes("关闭请求失败"), "关闭推送失败提示");
  assert.ok(comp.includes("waitForActivation("), "注册后等待激活，而不是用 .ready");

  const effectAt = comp.indexOf("useEffect(");
  assert.ok(effectAt > 0);
  const prefix = comp.slice(0, effectAt);
  assert.equal(prefix.includes("window"), false, "useEffect 前不得读 window");
  assert.equal(prefix.includes("navigator"), false, "useEffect 前不得读 navigator");
});

test("tests/migrations-expiry.test.ts 挂载 push-copy 用例", () => {
  const entry = read("tests/migrations-expiry.test.ts");
  assert.ok(entry.includes('import "./push-copy.test.ts";'), "必须挂到入口");
  assert.ok(
    entry.indexOf('import "./push-copy.test.ts";') >
      entry.indexOf('import "./push-policy.test.ts";'),
    "应追加在 push-policy import 之后"
  );
});
