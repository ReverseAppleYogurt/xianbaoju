/**
 * 仅供 node:test 子进程通过 --import 预载：覆盖 fetch，拦 Qmsg / OneBot 两类请求。
 * 日志只写 channel 与脱敏后的 urlPath；Qmsg 的 key 在路径里，绝不落盘。
 */
import { appendFileSync } from "node:fs";

const QMSG_MARKER = "/v3/jsend/";
const ONEBOT_PATH = "/send_group_msg";
const JSON_HEADERS = { "Content-Type": "application/json" };

function record(channel, urlPath) {
  const logPath = process.env.FETCH_STUB_LOG;
  if (!logPath) return;
  try {
    appendFileSync(logPath, `${JSON.stringify({ channel, urlPath })}\n`, "utf8");
  } catch {
    // 日志失败不能改变被测脚本的网络行为
  }
}

function json(payload) {
  return new Response(JSON.stringify(payload), { status: 200, headers: JSON_HEADERS });
}

function stubResponse(channel) {
  if (channel === "qmsg") {
    return json(
      process.env.QMSG_STUB_MODE === "fail"
        ? { success: false, code: 500, data: null }
        : { success: true, code: 0, data: 4242 }
    );
  }
  return json(
    process.env.ONEBOT_STUB_MODE === "fail"
      ? { status: "failed", retcode: 1400, data: null }
      : { status: "ok", retcode: 0, data: { message_id: 9001 } }
  );
}

globalThis.fetch = async (input, init) => {
  let pathname = "";
  try {
    pathname = new URL(String(input)).pathname;
  } catch {
    // 非 URL 输入无法解析 pathname，交给下方 fail-closed 分支拒绝
  }

  const qmsgIndex = pathname.indexOf(QMSG_MARKER);
  if (qmsgIndex >= 0) {
    // 截断在 key 之前：日志只保留 /v3/jsend/ 这个路径前缀。
    record("qmsg", pathname.slice(0, qmsgIndex + QMSG_MARKER.length));
    return stubResponse("qmsg");
  }
  if (pathname === ONEBOT_PATH || pathname.endsWith(ONEBOT_PATH)) {
    record("onebot", ONEBOT_PATH);
    return stubResponse("onebot");
  }

  // fail-closed：只允许上面两类已知请求，其余一律拒绝，避免测试子进程意外出网。
  // 只记录 pathname，绝不记录 key/token/完整 URL。
  throw new Error("[qq-digest-fetch-stub] unexpected fetch: " + pathname);
};
