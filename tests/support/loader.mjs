/**
 * 测试用的解析钩子（只影响测试进程，不改 src/）。
 *
 * src/ 里的相对 import 不写扩展名（Next 用 bundler 解析），而 node 的 ESM 解析器
 * 要求写全扩展名，所以直接 `import "../src/lib/db.ts"` 会在 `./schema` 这类
 * 内部 import 上抛 ERR_MODULE_NOT_FOUND。这里只对「相对路径且无扩展名」的
 * specifier 补一个 .ts，其余解析行为完全交给 node 默认实现。
 */
export async function resolve(specifier, context, nextResolve) {
  try {
    return await nextResolve(specifier, context);
  } catch (error) {
    if (specifier.startsWith(".") && !/\.[cm]?[jt]sx?$/.test(specifier)) {
      return nextResolve(`${specifier}.ts`, context);
    }
    throw error;
  }
}
