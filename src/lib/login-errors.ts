/**
 * 登录页错误码文案映射类型。
 *
 * 文案字面量仍定义在 `src/app/(site)/login/page.tsx`：既有源码断言直接读该文件，
 * 客户端注册表单通过 props 复用同一份映射，避免两处文案漂移。
 */
export type LoginErrors = Record<string, string>;
