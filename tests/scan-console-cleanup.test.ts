/**
 * scan-console 临时 profile 清理回归：
 * EBUSY/EPERM 只 warn 并重试，不能把业务 0 错误改成 exit 1。
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { rmWithRetry, consoleScanExitCode } from "../scripts/scan-console.mjs";

const source = fs.readFileSync(new URL("../scripts/scan-console.mjs", import.meta.url), "utf8");

type RmOptions = { recursive: boolean; force: boolean };

function fsError(code: string): Error & { code: string } {
  const error = new Error(code) as Error & { code: string };
  error.code = code;
  return error;
}

test("rmWithRetry：一次成功不等待、不重试", async () => {
  const calls: RmOptions[] = [];
  const result = await rmWithRetry("profile", {
    rm: (target, options) => {
      assert.equal(target, "profile");
      calls.push(options);
    },
    delay: async () => {
      throw new Error("不应等待");
    },
  });
  assert.deepEqual(result, { ok: true, attempts: 1, error: null });
  assert.deepEqual(calls, [{ recursive: true, force: true }]);
});

test("rmWithRetry：EBUSY 后有界退避，第二次成功", async () => {
  let calls = 0;
  const delays: number[] = [];
  const result = await rmWithRetry("profile", {
    rm: () => {
      calls += 1;
      if (calls === 1) throw fsError("EBUSY");
    },
    delay: async (ms) => {
      delays.push(ms);
    },
  });
  assert.deepEqual(delays, [200]);
  assert.equal(result.ok, true);
  assert.equal(result.attempts, 2);
});

test("rmWithRetry：持续 EBUSY/EPERM 返回失败但不抛，退避 200/500/1000 后停止", async () => {
  let calls = 0;
  const delays: number[] = [];
  const result = await rmWithRetry("profile", {
    rm: () => {
      calls += 1;
      throw fsError(calls === 1 ? "EBUSY" : "EPERM");
    },
    delay: async (ms) => {
      delays.push(ms);
    },
  });
  assert.equal(result.ok, false);
  assert.equal(result.attempts, 4);
  assert.deepEqual(delays, [200, 500, 1000]);
});

test("rmWithRetry：非锁占用错误立即返回，不重试", async () => {
  let calls = 0;
  const result = await rmWithRetry("profile", {
    rm: () => {
      calls += 1;
      throw fsError("EACCES");
    },
    delay: async () => {
      throw new Error("不应等待");
    },
  });
  assert.equal(result.ok, false);
  assert.equal(calls, 1);
});

test("清理失败不污染业务错误码：0 错误仍 exit 0，有错误仍 exit 1", async () => {
  const cleanup = await rmWithRetry("profile", {
    rm: () => {
      throw fsError("EBUSY");
    },
    delay: async () => {},
  });
  assert.equal(cleanup.ok, false);
  assert.equal(consoleScanExitCode(0), 0);
  assert.equal(consoleScanExitCode(3), 1);
  assert.match(source, /await closeWebSocket\(ws\);/);
  assert.match(source, /await stopChrome\(chrome\);/);
  assert.match(source, /const cleanup = await rmWithRetry\(profile\);/);
  assert.match(source, /if \(!cleanup\.ok\) \{[\s\S]*?console\.warn/);
  assert.match(source, /process\.exit\(consoleScanExitCode\(blocking\)\);/);
  assert.doesNotMatch(source, /process\.exit\([^)]*cleanup/);
});
