#!/usr/bin/env node
/**
 * PostgreSQL 结构差异只读巡检（report-only）。
 *
 * 只比较两个 SQL 文本文件：去 `--` 注释、规范化空白后提取 CREATE TABLE / CREATE INDEX，
 * 输出确定性差异报告。差异绝不阻断：两个文件可读时恒 exit 0；用法错误或文件不可读 exit 2。
 * 不联网、不读 .env*、不连数据库、不写文件。
 */
import fs from "node:fs";

const USAGE = "usage: node scripts/check-pg-schema.mjs --expected <file> --actual <file> [--json]";

const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const union = (a, b) => [...new Set([...a, ...b])].sort(cmp);

function fail(message, showUsage = false) {
  process.stderr.write(`ERROR ${message}${showUsage ? `\n${USAGE}` : ""}\n`);
  process.exit(2);
}

function parseArgs(argv) {
  let expectedFile = "db/schema.postgres.sql";
  let actualFile = null;
  let asJson = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") {
      asJson = true;
      continue;
    }
    if (arg === "--expected" || arg === "--actual") {
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) {
        fail(`${arg} requires a file path`, true);
      }
      if (arg === "--expected") expectedFile = value;
      else actualFile = value;
      i += 1;
      continue;
    }
    fail(`unknown argument: ${arg}`, true);
  }

  if (!actualFile) fail("missing required --actual <file>", true);
  return { expectedFile, actualFile, asJson };
}

function readText(file, label) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (error) {
    fail(`${label} file unreadable: ${file} (${error.code || error.message})`);
  }
}

function stripLineComments(sql) {
  let out = "";
  let quote = null;
  for (let i = 0; i < sql.length; i += 1) {
    const char = sql[i];
    const next = sql[i + 1];
    if (quote) {
      out += char;
      if (char === quote) {
        if (next === quote) {
          out += next;
          i += 1;
        } else {
          quote = null;
        }
      }
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      out += char;
      continue;
    }
    if (char === "-" && next === "-") {
      i += 2;
      while (i < sql.length && sql[i] !== "\n") i += 1;
      if (i < sql.length) out += "\n";
      continue;
    }
    out += char;
  }
  return out;
}

function normalizeSql(sql) {
  return stripLineComments(sql).replace(/\s+/g, " ").trim();
}

function normalizeIdentifier(name) {
  let value = String(name).trim();
  if (value.startsWith('"') && value.endsWith('"')) {
    value = value.slice(1, -1).replace(/""/g, '"');
  }
  return value.toLowerCase();
}

function normalizeExpression(value) {
  return String(value)
    .trim()
    .replace(/\s+/g, " ")
    .replace(/\s*([(),[\]:])\s*/g, "$1");
}

function normalizeType(value) {
  return String(value)
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/\s*([(),[\]])\s*/g, "$1")
    .trim();
}

function extractBalanced(text, openIndex) {
  let depth = 0;
  let quote = null;
  for (let i = openIndex; i < text.length; i += 1) {
    const char = text[i];
    const next = text[i + 1];
    if (quote) {
      if (char === quote) {
        if (next === quote) i += 1;
        else quote = null;
      }
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    if (char === "(") depth += 1;
    if (char === ")") {
      depth -= 1;
      if (depth === 0) {
        return { body: text.slice(openIndex + 1, i), end: i + 1 };
      }
    }
  }
  return null;
}

function splitTopLevel(body) {
  const parts = [];
  let start = 0;
  let depth = 0;
  let quote = null;
  for (let i = 0; i < body.length; i += 1) {
    const char = body[i];
    const next = body[i + 1];
    if (quote) {
      if (char === quote) {
        if (next === quote) i += 1;
        else quote = null;
      }
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    if (char === "(") depth += 1;
    if (char === ")") depth -= 1;
    if (char === "," && depth === 0) {
      parts.push(body.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = body.slice(start).trim();
  if (tail) parts.push(tail);
  return parts.filter(Boolean);
}

function splitNames(raw) {
  return raw
    .split(",")
    .map((item) => normalizeIdentifier(item.trim()))
    .filter(Boolean);
}

function isTableConstraint(part) {
  const head = part.replace(/^CONSTRAINT\s+(?:"?[\w.]+"?)\s+/i, "");
  return (
    /^(?:PRIMARY\s+KEY|UNIQUE|FOREIGN\s+KEY|EXCLUDE)\b/i.test(head) || /^CHECK\s*\(/i.test(head)
  );
}

function parseColumn(definition) {
  const nameMatch = definition.match(/^("(?:[^"]|"")+"|[A-Za-z_][\w$]*)\s+([\s\S]*)$/);
  if (!nameMatch) return null;

  const rest = nameMatch[2].trim();
  const typeMatch = rest.match(
    /^(DOUBLE\s+PRECISION|CHARACTER\s+VARYING|BIT\s+VARYING|NATIONAL\s+CHARACTER(?:\s+VARYING)?|[A-Za-z_][\w$]*)\s*(?:\(\s*([^)]*?)\s*\))?\s*((?:WITH|WITHOUT)\s+TIME\s+ZONE)?\s*((?:\[\s*\])*)\s*/i
  );
  if (!typeMatch) return null;

  let rawType = typeMatch[1];
  if (typeMatch[2]) rawType += `(${typeMatch[2]})`;
  if (typeMatch[3]) rawType += ` ${typeMatch[3]}`;
  if (typeMatch[4]) rawType += typeMatch[4];

  const tail = rest.slice(typeMatch[0].length);
  const defaultMatch = tail.match(
    /\bDEFAULT\s+(.+?)(?=\s+(?:NOT\s+NULL|NULL|PRIMARY\s+KEY|UNIQUE|REFERENCES|CHECK|CONSTRAINT|COLLATE|GENERATED)\b|$)/i
  );
  const referenceMatch = tail.match(
    /\bREFERENCES\s+([A-Za-z_][\w.]*)\s*(?:\(\s*([^)]*?)\s*\))?((?:\s+ON\s+(?:DELETE|UPDATE)\s+(?:CASCADE|RESTRICT|SET\s+NULL|SET\s+DEFAULT|NO\s+ACTION))*)/i
  );

  let references = null;
  if (referenceMatch) {
    references = `references ${normalizeIdentifier(referenceMatch[1])}`;
    if (referenceMatch[2]) {
      references += `(${splitNames(referenceMatch[2]).join(",")})`;
    }
    if (referenceMatch[3]) {
      references += ` ${normalizeExpression(referenceMatch[3]).toLowerCase()}`;
    }
  }

  return {
    name: normalizeIdentifier(nameMatch[1]),
    type: normalizeType(rawType),
    notNull: /\bNOT\s+NULL\b/i.test(tail),
    defaultValue: defaultMatch ? normalizeExpression(defaultMatch[1]) : null,
    primaryKey: /\bPRIMARY\s+KEY\b/i.test(tail),
    unique: /\bUNIQUE\b/i.test(tail),
    references,
  };
}

function applyTableConstraints(columns, constraintsText) {
  const primary = constraintsText.match(/\bPRIMARY\s+KEY\s*\(([^)]*)\)/i);
  if (primary) {
    for (const name of splitNames(primary[1])) {
      const column = columns.get(name);
      if (column) column.primaryKey = true;
    }
  }

  const uniqueRe = /\bUNIQUE\s*\(([^)]*)\)/gi;
  let uniqueMatch;
  while ((uniqueMatch = uniqueRe.exec(constraintsText)) !== null) {
    for (const name of splitNames(uniqueMatch[1])) {
      const column = columns.get(name);
      if (column) column.unique = true;
    }
  }

  const foreignRe =
    /\bFOREIGN\s+KEY\s*\(([^)]*)\)\s+REFERENCES\s+([A-Za-z_][\w.]*)\s*\(([^)]*)\)((?:[^\n]*(?:ON\s+(?:DELETE|UPDATE)\s+(?:CASCADE|RESTRICT|SET\s+NULL|SET\s+DEFAULT|NO\s+ACTION)))*)/gi;
  let foreignMatch;
  while ((foreignMatch = foreignRe.exec(constraintsText)) !== null) {
    let reference = `references ${normalizeIdentifier(foreignMatch[2])}(${splitNames(foreignMatch[3]).join(",")})`;
    const actions = foreignMatch[4].match(
      /ON\s+(?:DELETE|UPDATE)\s+(?:CASCADE|RESTRICT|SET\s+NULL|SET\s+DEFAULT|NO\s+ACTION)/gi
    );
    if (actions) reference += ` ${actions.map((item) => item.toLowerCase()).join(" ")}`;
    for (const name of splitNames(foreignMatch[1])) {
      const column = columns.get(name);
      if (column) column.references = reference;
    }
  }
}

function parseTables(sql) {
  const tables = new Map();
  const statementRe = /\bCREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?("?[\w.]+"?)\s*\(/gi;
  let match;
  while ((match = statementRe.exec(sql)) !== null) {
    const openIndex = match.index + match[0].length - 1;
    const balanced = extractBalanced(sql, openIndex);
    if (!balanced) continue;
    statementRe.lastIndex = balanced.end;

    const columns = new Map();
    const constraints = [];
    for (const part of splitTopLevel(balanced.body)) {
      if (isTableConstraint(part)) {
        constraints.push(part);
        continue;
      }
      const column = parseColumn(part);
      if (column) columns.set(column.name, column);
    }
    applyTableConstraints(columns, constraints.join(" "));
    tables.set(normalizeIdentifier(match[1]), { name: normalizeIdentifier(match[1]), columns });
  }
  return tables;
}

function parseIndexes(sql) {
  const indexes = new Map();
  const statementRe =
    /\bCREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?("?[\w.]+"?)\s+ON\s+("?[\w.]+"?)\s*(?:USING\s+([A-Za-z_][\w]*))?\s*\(/gi;
  let match;
  while ((match = statementRe.exec(sql)) !== null) {
    const openIndex = match.index + match[0].length - 1;
    const balanced = extractBalanced(sql, openIndex);
    if (!balanced) continue;
    statementRe.lastIndex = balanced.end;

    const name = normalizeIdentifier(match[1]);
    indexes.set(name, {
      name,
      table: normalizeIdentifier(match[2]),
      using: match[3] ? normalizeIdentifier(match[3]) : "default",
      columns: splitTopLevel(balanced.body).map(normalizeExpression).join(", "),
    });
  }
  return indexes;
}

function columnSignature(column) {
  const parts = [`type=${column.type}`];
  if (column.notNull) parts.push("notNull");
  if (column.defaultValue !== null) parts.push(`default=${column.defaultValue}`);
  if (column.primaryKey) parts.push("primaryKey");
  if (column.unique) parts.push("unique");
  if (column.references) parts.push(`references=${column.references}`);
  return parts.join(" ");
}

function indexSignature(index) {
  return `table=${index.table} using=${index.using} columns=(${index.columns})`;
}

function compareSchemas(expectedSql, actualSql) {
  const expectedTables = parseTables(expectedSql);
  const actualTables = parseTables(actualSql);
  const expectedIndexes = parseIndexes(expectedSql);
  const actualIndexes = parseIndexes(actualSql);
  const diffs = [];
  const add = (id, object, expected, actual) => {
    diffs.push({ id, object, expected, actual });
  };

  for (const tableName of union([...expectedTables.keys()], [...actualTables.keys()])) {
    const expectedTable = expectedTables.get(tableName);
    const actualTable = actualTables.get(tableName);
    if (!actualTable) {
      add("table_missing", `table:${tableName}`, "present", "absent");
      continue;
    }
    if (!expectedTable) {
      add("table_extra", `table:${tableName}`, "absent", "present");
      continue;
    }

    for (const columnName of union(
      [...expectedTable.columns.keys()],
      [...actualTable.columns.keys()]
    )) {
      const object = `table:${tableName}.column:${columnName}`;
      const expectedColumn = expectedTable.columns.get(columnName);
      const actualColumn = actualTable.columns.get(columnName);
      if (!actualColumn) {
        add("column_missing", object, columnSignature(expectedColumn), "absent");
        continue;
      }
      if (!expectedColumn) {
        add("column_extra", object, "absent", columnSignature(actualColumn));
        continue;
      }
      const expectedSignature = columnSignature(expectedColumn);
      const actualSignature = columnSignature(actualColumn);
      if (expectedSignature !== actualSignature) {
        add("column_diff", object, expectedSignature, actualSignature);
      }
    }
  }

  for (const indexName of union([...expectedIndexes.keys()], [...actualIndexes.keys()])) {
    const expectedIndex = expectedIndexes.get(indexName);
    const actualIndex = actualIndexes.get(indexName);
    if (!actualIndex) {
      add("index_missing", `index:${indexName}`, indexSignature(expectedIndex), "absent");
      continue;
    }
    if (!expectedIndex) {
      add("index_extra", `index:${indexName}`, "absent", indexSignature(actualIndex));
      continue;
    }
    const expectedSignature = indexSignature(expectedIndex);
    const actualSignature = indexSignature(actualIndex);
    if (expectedSignature !== actualSignature) {
      add("index_diff", `index:${indexName}`, expectedSignature, actualSignature);
    }
  }

  diffs.sort((a, b) => cmp(a.id, b.id) || cmp(a.object, b.object));
  return diffs;
}

const { expectedFile, actualFile, asJson } = parseArgs(process.argv.slice(2));
const expectedSql = normalizeSql(readText(expectedFile, "--expected"));
const actualSql = normalizeSql(readText(actualFile, "--actual"));
const diffs = compareSchemas(expectedSql, actualSql);

if (asJson) {
  console.log(
    JSON.stringify(
      {
        ok: true,
        reportOnly: true,
        expected: expectedFile,
        actual: actualFile,
        diffs,
      },
      null,
      2
    )
  );
} else {
  const show = (value) => (value === null || value === undefined ? "-" : String(value));
  console.log(
    diffs.length
      ? diffs
          .map(
            (diff) =>
              `DIFF ${diff.id} ${diff.object} expected=${show(diff.expected)} actual=${show(diff.actual)}`
          )
          .join("\n")
      : "OK schema matches"
  );
}
