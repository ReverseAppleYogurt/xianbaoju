import path from "node:path";
import Database from "better-sqlite3";
import { test, expect, type Page } from "@playwright/test";

/**
 * 灯箱切图是纯前端交互，但图集来自 post_images；E2E 库是每次运行从 zhxb.db 复制的临时副本，
 * 这里给最早一篇已发布帖子挂 3 张图，避免依赖真实数据里恰好有多图帖子。
 */
const dbPath = path.join(process.cwd(), "data", "e2e.db");
let postId = 0;

const IMAGE_URLS = [
  "https://example.com/gallery-1.jpg",
  "https://example.com/gallery-2.jpg",
  "https://example.com/gallery-3.jpg",
];

/** SSR 的缩略图先于 React 水合出现，重复点击直到灯箱真正打开。 */
async function openGallery(page: Page) {
  await expect
    .poll(
      async () => {
        await page.locator(".post-gallery-item").first().click();
        return page.locator(".lightbox").count();
      },
      { timeout: 15_000 }
    )
    .toBeGreaterThan(0);
}

test.beforeAll(() => {
  const db = new Database(dbPath);
  try {
    const row = db
      .prepare("SELECT id FROM posts WHERE status = 'published' ORDER BY id ASC LIMIT 1")
      .get() as { id: number } | undefined;
    if (!row) throw new Error("E2E 库缺少已发布帖子，无法验证灯箱切图");
    postId = row.id;

    db.prepare("DELETE FROM post_images WHERE post_id = ?").run(postId);
    const insert = db.prepare(
      "INSERT INTO post_images (post_id, url, width, height, sort, source, hash, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
    );
    const createdAt = new Date().toISOString();
    IMAGE_URLS.forEach((url, i) => {
      insert.run(postId, url, 800, 600, i, "e2e", "", "ok", createdAt);
    });
  } finally {
    db.close();
  }
});

test("灯箱底部按钮与左右空白循环切图", async ({ page }) => {
  await page.route("**/api/img**", (route) => route.abort());
  await page.goto(`/p/${postId}`, { waitUntil: "load" });
  await expect(page.locator(".post-gallery-item")).toHaveCount(3);

  await openGallery(page);
  const count = page.locator(".lightbox-count");
  await expect(count).toHaveText("1 / 3");
  await expect(page.getByRole("button", { name: "关闭" })).toBeVisible();

  const stage = page.locator(".lightbox-stage");
  const box = await stage.boundingBox();
  expect(box).not.toBeNull();
  const left = box!.x + 8;
  const right = box!.x + box!.width - 8;
  const middleY = box!.y + box!.height / 2;

  // 首张点左侧空白 → 末张；末张点右侧空白 → 第一张
  await page.mouse.click(left, middleY);
  await expect(count).toHaveText("3 / 3");
  await page.mouse.click(right, middleY);
  await expect(count).toHaveText("1 / 3");

  await page.getByRole("button", { name: "下一张" }).click();
  await expect(count).toHaveText("2 / 3");
  await page.getByRole("button", { name: "下一张" }).click();
  await expect(count).toHaveText("3 / 3");
  await page.getByRole("button", { name: "下一张" }).click();
  await expect(count).toHaveText("1 / 3");

  await page.getByRole("button", { name: "上一张" }).click();
  await expect(count).toHaveText("3 / 3");
  await page.mouse.click(left, middleY);
  await expect(count).toHaveText("2 / 3");

  await page.getByRole("button", { name: "关闭" }).click();
  await expect(page.locator(".lightbox")).toHaveCount(0);
});

test("Esc 关闭灯箱并把焦点还给原缩略图", async ({ page }) => {
  await page.route("**/api/img**", (route) => route.abort());
  await page.goto(`/p/${postId}`, { waitUntil: "load" });
  const trigger = page.locator(".post-gallery-item").first();
  await openGallery(page);
  await expect(page.getByRole("button", { name: "关闭" })).toBeFocused();

  await page.keyboard.press("Escape");
  await expect(page.locator(".lightbox")).toHaveCount(0);
  await expect(trigger).toBeFocused();
});

test("拖动图片不会误触左右切图", async ({ page }) => {
  await page.route("**/api/img**", (route) => route.abort());
  await page.goto(`/p/${postId}`, { waitUntil: "load" });
  await openGallery(page);
  const count = page.locator(".lightbox-count");
  await expect(count).toHaveText("1 / 3");

  const box = await page.locator(".lightbox-stage").boundingBox();
  expect(box).not.toBeNull();
  const startX = box!.x + box!.width / 2;
  const startY = box!.y + box!.height / 2;
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  await page.mouse.move(startX + 40, startY, { steps: 5 });
  await page.mouse.up();

  await expect(count).toHaveText("1 / 3");
});
