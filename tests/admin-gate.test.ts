import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  adminGateBlocks,
  isAdminPath,
  parseAdminAllowList,
  parseAdminGateSwitch,
} from "../src/lib/admin-gate.ts";
import { clientIpFromHeaders, isIpAddress } from "../src/lib/client-ip.ts";

test("后台路径识别：/admin 及其子路径，前后台其他路径不受影响", () => {
  assert.equal(isAdminPath("/admin"), true);
  assert.equal(isAdminPath("/admin/"), true);
  assert.equal(isAdminPath("/admin/login"), true);
  assert.equal(isAdminPath("/admin/sources/debug"), true);
  // 大小写与 URL 编码不能成为绕过口子
  assert.equal(isAdminPath("/ADMIN/Login"), true);
  assert.equal(isAdminPath("/%61dmin"), true);
  // 前缀相似但不是后台
  assert.equal(isAdminPath("/administrator"), false);
  assert.equal(isAdminPath("/adminx"), false);
  assert.equal(isAdminPath("/"), false);
});

test("白名单关闭态：留空 / 0 / off 不改变原有行为", () => {
  for (const raw of [undefined, null, "", "  ", "0", "off", "OFF", "none", "false"]) {
    assert.equal(parseAdminAllowList(raw).enabled, false, `raw=${String(raw)}`);
    assert.equal(adminGateBlocks({ pathname: "/admin/login", ip: "1.2.3.4", raw }), false);
  }
});

test("独立闸门开关：显式 off 保留统计白名单，显式 on 且白名单为空时 fail-closed", () => {
  const raw = "1.2.3.4";
  for (const gate of [undefined, null, "", "  "]) {
    assert.equal(parseAdminGateSwitch(gate), null, `gate=${String(gate)}`);
  }
  for (const gate of ["0", "off", "OFF", "false", "none"]) {
    assert.equal(parseAdminGateSwitch(gate), false, `gate=${gate}`);
    assert.equal(
      adminGateBlocks({ pathname: "/admin/login", ip: "8.8.8.8", raw, gate }),
      false,
      `gate=${gate} 时白名单仍用于统计，但不应阻断后台`
    );
  }
  for (const gate of ["1", "on", "true", "yes"]) {
    assert.equal(parseAdminGateSwitch(gate), true, `gate=${gate}`);
    assert.equal(adminGateBlocks({ pathname: "/admin/login", ip: "1.2.3.4", raw, gate }), false);
    assert.equal(adminGateBlocks({ pathname: "/admin/login", ip: "8.8.8.8", raw, gate }), true);
  }
  // 显式开启但没有可用白名单：全阻断；拿不到可信 IP 时仍放行，避免自锁
  assert.equal(adminGateBlocks({ pathname: "/admin", ip: "8.8.8.8", raw: "", gate: "on" }), true);
  assert.equal(adminGateBlocks({ pathname: "/admin", ip: "local", raw: "", gate: "on" }), false);
  // 未设置/拼写未知时沿用旧行为：白名单有值才启用
  assert.equal(adminGateBlocks({ pathname: "/admin", ip: "8.8.8.8", raw, gate: "" }), true);
  assert.equal(adminGateBlocks({ pathname: "/admin", ip: "8.8.8.8", raw, gate: "enabled" }), true);
  assert.equal(adminGateBlocks({ pathname: "/admin", ip: "8.8.8.8", raw: "", gate: "" }), false);
});

test("精确 IP 白名单：只有列出的地址能进后台", () => {
  const raw = "1.2.3.4, 2001:db8::5";
  assert.equal(adminGateBlocks({ pathname: "/admin", ip: "1.2.3.4", raw }), false);
  assert.equal(adminGateBlocks({ pathname: "/admin/login", ip: "2001:db8::5", raw }), false);
  assert.equal(adminGateBlocks({ pathname: "/admin/login", ip: "1.2.3.5", raw }), true);
  assert.equal(adminGateBlocks({ pathname: "/admin/login", ip: "2001:db8::6", raw }), true);
  // 非后台路径一律放行，不影响前台
  assert.equal(adminGateBlocks({ pathname: "/", ip: "1.2.3.5", raw }), false);
  assert.equal(adminGateBlocks({ pathname: "/p/123", ip: "1.2.3.5", raw }), false);
});

test("IPv4 CIDR：网段内放行、网段外拒绝，含 /0 与 /32 边界", () => {
  assert.equal(adminGateBlocks({ pathname: "/admin", ip: "10.9.8.7", raw: "10.0.0.0/8" }), false);
  assert.equal(adminGateBlocks({ pathname: "/admin", ip: "11.0.0.1", raw: "10.0.0.0/8" }), true);
  assert.equal(adminGateBlocks({ pathname: "/admin", ip: "8.8.8.8", raw: "0.0.0.0/0" }), false);
  assert.equal(adminGateBlocks({ pathname: "/admin", ip: "8.8.8.8", raw: "8.8.8.8/32" }), false);
  assert.equal(adminGateBlocks({ pathname: "/admin", ip: "8.8.8.9", raw: "8.8.8.8/32" }), true);
});

test("拿不到可信 IP（未配 TRUST_PROXY）时不阻断，避免把管理员一起锁在门外", () => {
  assert.equal(adminGateBlocks({ pathname: "/admin/login", ip: "local", raw: "1.2.3.4" }), false);
  assert.equal(adminGateBlocks({ pathname: "/admin/login", ip: "", raw: "1.2.3.4" }), false);
});

test("白名单写错（无一条合法条目）时默认拒绝，不悄悄放行全站", () => {
  const parsed = parseAdminAllowList("admin.example.com, 1.2.3.999, 10.0.0.0/40");
  assert.equal(parsed.enabled, true);
  assert.deepEqual(parsed.exact, []);
  assert.deepEqual(parsed.cidrs, []);
  assert.equal(
    adminGateBlocks({ pathname: "/admin", ip: "1.2.3.4", raw: "admin.example.com" }),
    true
  );
});

test("客户端 IP 采信规则：只有声明了可信反代才读转发头，非法值一律丢弃", () => {
  const nginx = new Headers({
    "x-real-ip": "203.0.113.9",
    "x-forwarded-for": "6.6.6.6, 203.0.113.9",
  });
  assert.equal(clientIpFromHeaders(nginx, "nginx"), "203.0.113.9");
  // 未声明可信反代：即使带 XFF 也不采信（否则每请求换头即可换限流桶/绕过白名单）
  assert.equal(clientIpFromHeaders(nginx, ""), "local");
  assert.equal(clientIpFromHeaders(nginx, "0"), "local");
  // 泛化的 1 不读 x-real-ip，只按 XFF 方向取
  assert.equal(clientIpFromHeaders(nginx, "1"), "203.0.113.9");
  assert.equal(clientIpFromHeaders(nginx, "left"), "6.6.6.6");
  // 伪造的非法值不能当成 IP
  const forged = new Headers({ "x-forwarded-for": "not-an-ip", "x-real-ip": "also-bad" });
  assert.equal(clientIpFromHeaders(forged, "nginx"), "local");
  assert.equal(clientIpFromHeaders(forged, "1"), "local");
  assert.equal(isIpAddress("1.2.3.4"), true);
  assert.equal(isIpAddress("1.2.3.256"), false);
  assert.equal(isIpAddress("::1"), true);
  assert.equal(isIpAddress("hello"), false);
});

test("前台不再渲染后台入口，且 proxy 挂上了后台闸门", () => {
  const sidebar = fs.readFileSync(
    path.join(process.cwd(), "src", "components", "sidebar.tsx"),
    "utf8"
  );
  assert.ok(!/href="\/admin"/.test(sidebar), "侧栏不应再有指向 /admin 的链接");
  assert.ok(!/后台管理/.test(sidebar), "侧栏不应再出现「后台管理」字样");

  const proxy = fs.readFileSync(path.join(process.cwd(), "src", "proxy.ts"), "utf8");
  assert.match(proxy, /ADMIN_ALLOWED_IPS/);
  assert.match(proxy, /ADMIN_GATE_ENABLED/);
  assert.match(proxy, /adminGateBlocks\(/);
  assert.match(proxy, /X-Robots-Tag/);
});

test("purgeDemoAction 复用 demo_purged 幂等闸并写动作级审计", () => {
  const actions = fs.readFileSync(
    path.join(process.cwd(), "src", "app", "admin", "actions.ts"),
    "utf8"
  );
  const start = actions.indexOf("export async function purgeDemoAction");
  assert.ok(start >= 0, "actions.ts 缺少 purgeDemoAction");
  const end = actions.indexOf("export async function ", start + 1);
  const body = actions.slice(start, end < 0 ? undefined : end);
  assert.match(body, /SELECT v FROM channels_meta WHERE k = 'demo_purged'/);
  assert.match(body, /for \(const sql of PURGE_DEMO_SQL\)/);
  assert.ok(
    body.indexOf("SELECT v FROM channels_meta WHERE k = 'demo_purged'") <
      body.indexOf("for (const sql of PURGE_DEMO_SQL)"),
    "命中幂等标记必须早于任何 PURGE_DEMO_SQL 执行"
  );
  assert.match(body, /if \(purged\?\.v === "1"\)/);
  assert.match(body, /event:\s*"admin_action",\s*action:\s*"purge_demo"/);
  assert.ok(
    (body.match(/event: "admin_action"/g) ?? []).length >= 2,
    "跳过与执行两条路径都要留动作级审计"
  );
  assert.doesNotMatch(body, /password|cookie|ADMIN_SECRET/i);
});

test("createPostAction 与 addAdAction 收口 channelId、price、position 输入上限", () => {
  const actions = fs.readFileSync(
    path.join(process.cwd(), "src", "app", "admin", "actions.ts"),
    "utf8"
  );
  const bodyOf = (fn: string): string => {
    const start = actions.indexOf(`export async function ${fn}`);
    assert.ok(start >= 0, `actions.ts 缺少 ${fn}`);
    const end = actions.indexOf("export async function ", start + 1);
    return actions.slice(start, end < 0 ? undefined : end);
  };
  const create = bodyOf("createPostAction");
  assert.match(create, /!Number\.isSafeInteger\(channelId\) \|\| channelId <= 0/);
  assert.match(create, /SELECT id FROM channels WHERE id = \? LIMIT 1/);
  assert.match(create, /price !== null && \(!Number\.isFinite\(price\) \|\| price < 0\)/);
  assert.ok(
    create.indexOf("SELECT id FROM channels WHERE id = ?") < create.indexOf("await createPost(")
  );
  assert.ok(create.indexOf("price < 0") < create.indexOf("await createPost("));
  const addAd = bodyOf("addAdAction");
  assert.match(addAd, /!Number\.isInteger\(position\) \|\| position < 1 \|\| position > 50/);
  assert.ok(addAd.indexOf("position > 50") < addAd.indexOf("await createAd("));
});

test("toggleFavoriteAction 写前校验帖子已发布，阻断孤立收藏", () => {
  const actions = fs.readFileSync(
    path.join(process.cwd(), "src", "app", "(site)", "p", "[id]", "actions.ts"),
    "utf8"
  );
  const start = actions.indexOf("export async function toggleFavoriteAction");
  assert.ok(start >= 0, "详情 actions.ts 缺少 toggleFavoriteAction");
  const end = actions.indexOf("export async function ", start + 1);
  const body = actions.slice(start, end < 0 ? undefined : end);
  assert.match(body, /SELECT id FROM posts WHERE id = \? AND status = 'published' LIMIT 1/);
  assert.ok(
    body.indexOf("AND status = 'published'") < body.indexOf("await toggleFavorite("),
    "已发布校验必须早于 toggleFavorite 写入"
  );
});
