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
  assert.match(tryBody, /revalidatePath\("\/"\)/);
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
