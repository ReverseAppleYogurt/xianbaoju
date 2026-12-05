import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

/**
 * check-cd.mjs 的负向自测入口。
 * 判定器把全部 _BAD_ 反例内置在 --self-test 里（内存样本，不写临时文件）；
 * 这里只负责执行它，并把被捕获的用例数转成 check-guards.mjs 可核验的计数格式。
 */
const here = path.dirname(fileURLToPath(import.meta.url));
const checker = path.join(here, "check-cd.mjs");
const r = spawnSync(process.execPath, [checker, "--self-test"], { encoding: "utf8" });
const out = `${r.stdout || ""}${r.stderr || ""}`;
process.stdout.write(out);

const m = out.match(/反例\s*(\d+)\/(\d+)\s*被正确捕获/);
const caught = m ? Number(m[1]) : 0;
const total = m ? Number(m[2]) : 0;
console.log(`\n结果: ${caught}/${total} pass`);
process.exit(r.status === 0 && total > 0 && caught === total ? 0 : 1);
