/**
 * 用户会话 payload 的纯编解码：不引入 next/headers，便于 node:test 覆盖会话版本不变量。
 *
 * payload = <userId>.<expiresAt>.<authEpoch>，整体再被 user-auth.ts 用 HMAC 签名。
 * epoch 与 users.auth_epoch 比对，密码重置后旧 cookie 立即失效。
 */
export type UserSessionPayload = {
  userId: number;
  expiresAt: number;
  epoch: number;
};

export function encodeUserSession(userId: number, expiresAt: number, epoch: number): string {
  return `${userId}.${expiresAt}.${epoch}`;
}

export function decodeUserSession(payload: string): UserSessionPayload | null {
  const parts = payload.split(".");
  if (parts.length !== 3) return null;
  const [idRaw, expRaw, epochRaw] = parts;
  const userId = Number(idRaw);
  const expiresAt = Number(expRaw);
  const epoch = Number(epochRaw);
  if (
    !Number.isSafeInteger(userId) ||
    userId <= 0 ||
    !Number.isSafeInteger(expiresAt) ||
    expiresAt <= 0 ||
    !Number.isSafeInteger(epoch) ||
    epoch < 0
  ) {
    return null;
  }
  return { userId, expiresAt, epoch };
}
