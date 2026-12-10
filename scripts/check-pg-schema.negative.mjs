#!/usr/bin/env node
/**
 * check-pg-schema.mjs 的可证伪负测：临时目录内造变异 DDL，逐一断言差异 id 与退出码。
 * 全部通过 exit 0，否则 exit 1；退出前删除临时目录。不硬编码行号。
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const checker = path.join(scriptDir, "check-pg-schema.mjs");
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "xbj-pg-schema-"));
const results = [];

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function record(name, fn) {
  try {
    fn();
    results.push({ name, ok: true });
    console.log(`OK ${name}`);
  } catch (error) {
    results.push({ name, ok: false, error: error.message });
    console.error(`FAIL ${name}: ${error.message}`);
  }
}

function runChecker(expectedPath, actualPath) {
  return spawnSync(
    process.execPath,
    [checker, "--expected", expectedPath, "--actual", actualPath, "--json"],
    { encoding: "utf8" }
  );
}

function parseReport(result, name) {
  assert(!result.error, `${name}: spawn failed: ${result.error && result.error.message}`);
  assert(
    result.status === 0,
    `${name}: checker exit=${result.status} stderr=${(result.stderr || "").trim()}`
  );
  let report;
  try {
    report = JSON.parse(result.stdout);
  } catch {
    throw new Error(`${name}: stdout is not JSON: ${(result.stdout || "").slice(0, 200)}`);
  }
  assert(report.ok === true, `${name}: report.ok=${report.ok}`);
  assert(report.reportOnly === true, `${name}: report.reportOnly=${report.reportOnly}`);
  assert(Array.isArray(report.diffs), `${name}: diffs is not an array`);
  return report;
}

function writePair(name, expectedSql, actualSql) {
  const expectedPath = path.join(tempDir, `${name}.expected.sql`);
  const actualPath = path.join(tempDir, `${name}.actual.sql`);
  fs.writeFileSync(expectedPath, expectedSql, "utf8");
  fs.writeFileSync(actualPath, actualSql, "utf8");
  return { expectedPath, actualPath };
}

function replaceOnce(sql, from, to) {
  assert(sql.includes(from), `fixture fragment missing: ${from}`);
  return sql.replace(from, to);
}

function diffCase(name, expectedSql, actualSql, expectedId, inspect) {
  record(name, () => {
    const { expectedPath, actualPath } = writePair(name, expectedSql, actualSql);
    const report = parseReport(runChecker(expectedPath, actualPath), name);
    const found = report.diffs.find((diff) => diff.id === expectedId);
    const ids = report.diffs.map((diff) => diff.id).join(",") || "none";
    assert(found, `${name}: expected diff id ${expectedId}, got ${ids}`);
    if (inspect) inspect(found, report);
  });
}

const META_TABLE = `CREATE TABLE app_meta (
  id BIGSERIAL PRIMARY KEY,
  label TEXT NOT NULL DEFAULT '',
  hits INTEGER NOT NULL DEFAULT 0
);`;
const META_INDEX = `CREATE INDEX idx_app_meta_label ON app_meta (label);`;
const EVENT_TABLE = `CREATE TABLE app_events (
  id BIGSERIAL PRIMARY KEY,
  meta_id BIGINT NOT NULL REFERENCES app_meta(id) ON DELETE CASCADE,
  name TEXT NOT NULL
);`;
const EVENT_INDEX = `CREATE INDEX idx_app_events_name ON app_events (name);`;
const BASE_DDL = [META_TABLE, META_INDEX, EVENT_TABLE, EVENT_INDEX].join("\n\n");

try {
  diffCase(
    "missing-table",
    BASE_DDL,
    [META_TABLE, META_INDEX].join("\n\n"),
    "table_missing",
    (diff) => assert(diff.object === "table:app_events", `missing-table object=${diff.object}`)
  );

  diffCase(
    "extra-column",
    BASE_DDL,
    replaceOnce(
      BASE_DDL,
      "  name TEXT NOT NULL\n);",
      "  name TEXT NOT NULL,\n  extra TEXT NOT NULL DEFAULT ''\n);"
    ),
    "column_extra",
    (diff) =>
      assert(diff.object === "table:app_events.column:extra", `extra-column object=${diff.object}`)
  );

  diffCase(
    "type-diff",
    BASE_DDL,
    replaceOnce(BASE_DDL, "  hits INTEGER NOT NULL DEFAULT 0", "  hits BIGINT NOT NULL DEFAULT 0"),
    "column_diff",
    (diff) => {
      assert(diff.expected.includes("type=integer"), `type-diff expected=${diff.expected}`);
      assert(diff.actual.includes("type=bigint"), `type-diff actual=${diff.actual}`);
    }
  );

  diffCase(
    "missing-index",
    BASE_DDL,
    [META_TABLE, EVENT_TABLE, EVENT_INDEX].join("\n\n"),
    "index_missing",
    (diff) =>
      assert(diff.object === "index:idx_app_meta_label", `missing-index object=${diff.object}`)
  );

  diffCase(
    "default-diff",
    BASE_DDL,
    replaceOnce(BASE_DDL, "  hits INTEGER NOT NULL DEFAULT 0", "  hits INTEGER NOT NULL DEFAULT 1"),
    "column_diff",
    (diff) => {
      assert(diff.expected.includes("default=0"), `default-diff expected=${diff.expected}`);
      assert(diff.actual.includes("default=1"), `default-diff actual=${diff.actual}`);
    }
  );

  record("identical-no-diff", () => {
    const expectedPath = path.join(tempDir, "identical.sql");
    fs.writeFileSync(expectedPath, BASE_DDL, "utf8");
    const report = parseReport(runChecker(expectedPath, expectedPath), "identical-no-diff");
    assert(report.diffs.length === 0, `identical-no-diff diffs=${report.diffs.length}`);
  });

  record("missing-actual-exit-2", () => {
    const expectedPath = path.join(tempDir, "missing-actual.expected.sql");
    const actualPath = path.join(tempDir, "does-not-exist.actual.sql");
    fs.writeFileSync(expectedPath, BASE_DDL, "utf8");
    const result = runChecker(expectedPath, actualPath);
    assert(result.status === 2, `missing-actual exit=${result.status}`);
    assert(/unreadable/i.test(result.stderr || ""), `missing-actual stderr=${result.stderr}`);
  });

  const failed = results.filter((result) => !result.ok).length;
  console.log(`SELFTEST cases=${results.length} failed=${failed}`);
  if (failed === 0) {
    console.log(`结果: ${results.length - failed}/${results.length} pass`);
  }
  process.exitCode = failed ? 1 : 0;
} finally {
  fs.rmSync(tempDir, { recursive: true, force: true });
}
