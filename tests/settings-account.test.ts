/**
 * settings 账号删除回归：redirect() 必须留在 try 外。
 * NEXT_REDIRECT 是 Next.js 用异常实现的控制流，放在 try 内会被同层 catch 吞掉。
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const source = fs.readFileSync(
  new URL("../src/app/(site)/settings/account/actions.ts", import.meta.url),
  "utf8"
);

function deleteAccountSource(): string {
  const start = source.indexOf("export async function deleteAccountAction");
  assert.ok(start >= 0, "应存在 deleteAccountAction");
  return source.slice(start);
}

test("deleteAccountAction：try 块内没有 redirect，NEXT_REDIRECT 不会被 catch 吞掉", () => {
  const fn = deleteAccountSource();
  const tryStart = fn.indexOf("try {");
  const catchStart = fn.indexOf("} catch {", tryStart);
  assert.ok(tryStart >= 0 && catchStart > tryStart, "应保留 try/catch 捕获真实删除失败");

  const tryBody = fn.slice(tryStart, catchStart);
  assert.doesNotMatch(tryBody, /redirect\(/);
  assert.match(tryBody, /await deleteUserAccount\(/);
  assert.doesNotMatch(tryBody, /revalidatePath\(/);
});

test("删除失败与真实异常仍分别跳 confirm / internal，成功跳 deleted", () => {
  const fn = deleteAccountSource();
  assert.match(
    fn,
    /\}\s*catch\s*\{[\s\S]*?redirect\("\/settings\/account\?error=internal"\);[\s\S]*?\}\s*if \(!result\) redirect\("\/settings\/account\?error=confirm"\);/
  );
  assert.match(fn, /await clearUserCookie\(\);/);
  assert.match(fn, /redirect\("\/\?account=deleted"\);/);
});

test("删除成功后 revalidatePath 抛错也不影响清 cookie 与成功跳转", () => {
  const fn = deleteAccountSource();
  const mainCatch = fn.indexOf("} catch {", fn.indexOf("try {"));
  const afterMain = fn.slice(mainCatch);
  const revalidateAt = afterMain.indexOf('revalidatePath("/")');
  assert.ok(revalidateAt >= 0, "主 try 之后仍应做缓存失效");

  const guardStart = afterMain.lastIndexOf("try {", revalidateAt);
  const guardEnd = afterMain.indexOf("} catch", revalidateAt);
  assert.ok(guardStart >= 0 && guardEnd > guardStart, "revalidatePath 必须被独立 try/catch 包住");
  const guard = afterMain.slice(guardStart, guardEnd);
  assert.match(guard, /revalidatePath\("\/"\)/);
  assert.doesNotMatch(guard, /redirect\(|clearUserCookie\(/);

  const cookieAt = afterMain.indexOf("await clearUserCookie();");
  const deletedAt = afterMain.indexOf('redirect("/?account=deleted");');
  assert.ok(cookieAt > guardEnd && deletedAt > cookieAt, "缓存失效兜底后仍清 cookie 再跳成功页");
});
