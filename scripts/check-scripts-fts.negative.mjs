#!/usr/bin/env node
/**
 * check-scripts-fts.mjs 的可证伪负测（#65）：全部在 os.tmpdir() 影子目录执行，不碰真实脚本。
 * 覆盖：缺注册 FAIL（UPDATE/INSERT/DELETE posts）、豁免 PASS、注册 PASS、非 posts 脚本 PASS、
 * 注释/非 SQL 字符串误报不触发、真实样板文件摘除注册后 FAIL。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const checker = path.join(here, "check-scripts-fts.mjs");
const realScripts = path.join(here, "..", "scripts");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "scripts-fts-neg-"));
let pass = 0;
let total = 0;

const HEAD = 'import Database from "better-sqlite3";\n';
const REGISTER =
  'import { registerFtsFunctions } from "../src/lib/fts.ts";\n' +
  'import { SqlJsCompat } from "../src/lib/sqlite-driver.ts";\n' +
  "registerFtsFunctions(new SqlJsCompat(db));\n";

function runCase(label, files, wantExit, hint) {
  total += 1;
  const d = path.join(tmp, `case-${total}`);
  fs.mkdirSync(d, { recursive: true });
  for (const [name, text] of Object.entries(files)) {
    fs.writeFileSync(path.join(d, name), text, "utf8");
  }
  const r = spawnSync(process.execPath, [checker, "--dir", d], {
    cwd: path.join(here, ".."),
    encoding: "utf8",
  });
  const out = `${r.stdout || ""}${r.stderr || ""}`;
  const hit = r.status === wantExit && (!hint || out.includes(hint));
  console.log(`${hit ? "PASS" : "FAIL"} ${label} (exit=${r.status}, hint=${hint ?? "-"})`);
  if (hit) pass += 1;
  else console.log(out.slice(-400));
}

runCase(
  "基线：已注册 registerFtsFunctions/SqlJsCompat 的 posts 写脚本 PASS",
  {
    "compliant.mjs":
      HEAD + REGISTER + 'db.prepare("UPDATE posts SET title = ? WHERE id = ?").run("x", 1);\n',
  },
  0,
  "违规 0 个"
);
runCase(
  "缺注册 + UPDATE posts FAIL",
  {
    "missing-update.mjs":
      HEAD + 'db.prepare("UPDATE posts SET title = ? WHERE id = ?").run("x", 1);\n',
  },
  1,
  "missing-update.mjs"
);
runCase(
  "缺注册 + INSERT INTO posts FAIL",
  {
    "missing-insert.mjs": HEAD + 'db.prepare("INSERT INTO posts (title) VALUES (?)").run("x");\n',
  },
  1,
  "missing-insert.mjs"
);
runCase(
  "缺注册 + DELETE FROM posts FAIL",
  {
    "missing-delete.mjs": HEAD + 'db.prepare("DELETE FROM posts WHERE id = ?").run(1);\n',
  },
  1,
  "missing-delete.mjs"
);
runCase(
  "显式 // FTS-WAIVER: <reason> 豁免 PASS",
  {
    "waived.mjs":
      HEAD +
      "// FTS-WAIVER: 仅改价目标记，不触 posts_fts_au 的 title/content/platform 列\n" +
      'db.prepare("UPDATE posts SET price_flag = ? WHERE id = ?").run("high", 1);\n',
  },
  0,
  "违规 0 个"
);
runCase(
  "非 posts 写脚本 PASS（只写 post_links）",
  {
    "links-only.mjs":
      HEAD + 'db.prepare("UPDATE post_links SET target_url = ? WHERE id = ?").run("x", 1);\n',
  },
  0,
  "违规 0 个"
);
runCase(
  "注释与非 SQL 字符串误报不触发",
  {
    "false-positive.mjs":
      HEAD +
      "// UPDATE posts SET title = '注释里的 SQL' WHERE id = 1\n" +
      "/* INSERT INTO posts (title) VALUES ('块注释') */\n" +
      'const hint = "请检查 UPDATE posts SET title = ? WHERE id = ? 的调用点";\n' +
      'const probe = "UPDATE posts";\n' +
      'db.prepare("UPDATE post_links SET target_url = ? WHERE id = ?").run("x", 1);\n',
  },
  0,
  "违规 0 个"
);

// 真实样板变异证伪：把 scripts/backfill-platform.mjs 的 FTS 注册摘掉后必须 FAIL
// （证明存量豁免表不会放通已注册样板文件的回退）。
const sample = fs.readFileSync(path.join(realScripts, "backfill-platform.mjs"), "utf8");
const mutated = sample
  .replace(/^\s*import \{ registerFtsFunctions \}.*\r?\n/m, "")
  .replace(/^\s*import \{ SqlJsCompat \}.*\r?\n/m, "")
  .replace(/^\s*registerFtsFunctions\(new SqlJsCompat\(db\)\);.*\r?\n/m, "");
if (mutated === sample) throw new Error("真实样板变异未生效：backfill-platform.mjs");
runCase(
  "真实样板 backfill-platform.mjs 摘除 FTS 注册后 FAIL",
  { "backfill-platform.mjs": mutated },
  1,
  "backfill-platform.mjs"
);

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n结果: ${pass}/${total} pass`);
process.exit(pass === total ? 0 : 1);
