import { mkdir } from "node:fs/promises";
import Database from "better-sqlite3";
import { test, expect } from "./fixtures";

const PASSWORD = process.env.ADMIN_PASSWORD;
if (!PASSWORD) throw new Error("缺少 ADMIN_PASSWORD：应由 playwright.config.ts 注入");

/** 给截图用例造两条公网来源事件，避免空库只能看到空态。 */
function seedAnalyticsIpRows() {
  const db = new Database("data/e2e.db");
  try {
    const ips = ["120.24.78.68", "198.51.100.42"];
    db.prepare(`DELETE FROM stat_events WHERE ip_full IN (?, ?)`).run(...ips);
    const insert = db.prepare(
      `INSERT INTO stat_events
         (kind, target_type, target_id, path, channel_slug, visitor_key, source_type, source,
          device, region, ip_label, ip_full, visitor_stable, extra, device_model, device_os,
          device_browser, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    const stamp = new Date(Date.now() + 8 * 3600_000).toISOString().replace("T", " ").slice(0, 19);
    insert.run(
      "pageview",
      "site",
      0,
      "/",
      "",
      "e2e-ip-pv",
      "direct",
      "",
      "desktop",
      "广东省|深圳市",
      "120.24.78.*",
      ips[0],
      "",
      "",
      "K",
      "Windows 10",
      "Chrome 158",
      stamp
    );
    insert.run(
      "click",
      "post",
      1,
      "/go/1",
      "",
      "e2e-ip-click",
      "direct",
      "",
      "desktop",
      "huadong",
      "198.51.100.*",
      ips[1],
      "",
      "",
      "K",
      "Windows 10",
      "Chrome 158",
      stamp
    );
  } finally {
    db.close();
  }
}

test("后台：未登录跳转 → 登录 → 概览与关键页可用", async ({ page, errors }) => {
  await page.goto("/admin");
  await page.waitForURL(/\/admin\/login/);

  await page.fill("#password", PASSWORD);
  await page.getByRole("button", { name: /进入后台|登录/ }).click();
  await page.waitForURL(/\/admin$/);

  await expect(page.getByText("待审核", { exact: false }).first()).toBeVisible();
  await expect(page.getByRole("link", { name: "采集", exact: true })).toBeVisible();

  for (const [path, text] of [
    ["/admin/sources", "采集源"],
    ["/admin/push", "推送通道"],
    ["/admin/ads", "广告位"],
    ["/admin/comments", "评论审核"],
    ["/admin/activities", "官方开关只影响活动页"],
  ] as const) {
    await page.goto(path);
    await expect(page.getByText(text, { exact: false }).first()).toBeVisible();
  }

  expect(errors).toEqual([]);
});

test("后台：分析页 IP TOP10 证据截图", async ({ page, errors }) => {
  await page.goto("/admin");
  await page.waitForURL(/\/admin\/login/);

  await page.fill("#password", PASSWORD);
  await page.getByRole("button", { name: /进入后台|登录/ }).click();
  await page.waitForURL(/\/admin$/);

  seedAnalyticsIpRows();
  await page.goto("/admin/analytics");

  for (const text of [
    "在线来源 IP TOP10（近 5 分钟）",
    "转链点击来源 IP TOP10（今日）",
    "今日 PV（页面浏览量）",
    "今日 UV（独立访客数）",
  ]) {
    await expect(page.getByText(text, { exact: false }).first()).toBeVisible();
  }

  await mkdir("artifacts", { recursive: true });
  await page.screenshot({ path: "artifacts/admin-analytics-ip.png", fullPage: true });

  for (const [label, name] of [
    ["在线来源 IP TOP10（近 5 分钟）", "admin-analytics-online-ip.png"],
    ["转链点击来源 IP TOP10（今日）", "admin-analytics-click-ip.png"],
  ] as const) {
    const panel = page.locator(".panel").filter({ hasText: label }).first();
    await expect(panel).toBeVisible();
    await panel.screenshot({ path: `artifacts/${name}` });
  }
  // 安全面板仅在近 24h 有 sec 事件时渲染；E2E 空库无事件时跳过局部截图。
  const securityPanel = page
    .locator(".panel")
    .filter({ has: page.getByText("来源 IP TOP10", { exact: true }) })
    .first();
  if ((await securityPanel.count()) > 0) {
    await expect(securityPanel).toBeVisible();
    await securityPanel.screenshot({ path: "artifacts/admin-analytics-security-ip.png" });
  }

  expect(errors).toEqual([]);
});

test("后台：错误密码被拒绝", async ({ page }) => {
  await page.goto("/admin/login");
  await page.fill("#password", "definitely-wrong-password");
  await page.getByRole("button", { name: /进入后台|登录/ }).click();
  await expect(page.locator(".notice.warn")).toBeVisible();
});
