import Database from "better-sqlite3";

/**
 * sql.js API 的兼容层，底层用 better-sqlite3（WAL 模式）。
 *
 * 为什么需要这一层：项目里 `defaults` / `seed` / `demo-purge` / `fts` / `migrations`
 * 共 96 处调用 sql.js 专有 API（`db.exec()[0].values`、`prepare().bind().step().getAsObject()`、
 * `create_function`）。直接全量重写这 96 处风险极高（本机无 git，回滚全靠文件备份）。
 * 这里实现同样的方法签名，让上层代码一行不改就能跑在 better-sqlite3 上。
 *
 * POC 已验证（scripts/poc-better-sqlite3.mjs）：同一份库、同样的 FTS 自定义函数，
 * 3 个真实查询的命中数/排序/BM25 分数/结果集与 sql.js **完全一致（分数差 0）**。
 */

export type SqlJsResult = { columns: string[]; values: unknown[][] };

/**
 * sql.js 允许参数里出现 `undefined`（当 null 处理），better-sqlite3 会直接抛
 * `TypeError: Invalid value`。统一在这里归一化。
 */
function normalize(params: unknown[]): unknown[] {
  return params.map((v) => {
    if (v === undefined) return null;
    if (typeof v === "boolean") return v ? 1 : 0;
    return v;
  });
}

/** 模拟 sql.js 的 Statement：bind → 多次 step → getAsObject → free */
class CompatStatement {
  private stmt: Database.Statement | null;
  private params: unknown[] = [];
  private rows: Record<string, unknown>[] | null = null;
  private index = 0;
  private row: Record<string, unknown> | null = null;

  constructor(raw: Database.Database, sql: string) {
    this.stmt = raw.prepare(sql);
  }

  bind(params: unknown[]): boolean {
    this.params = normalize(params);
    return true;
  }

  step(): boolean {
    if (!this.stmt) return false;
    if (this.rows === null) {
      // better-sqlite3 的 reader 判断等价于「这条语句会不会返回行」
      this.rows = this.stmt.reader
        ? (this.stmt.all(...(this.params as never[])) as Record<string, unknown>[])
        : (this.stmt.run(...(this.params as never[])), []);
    }
    if (this.index >= this.rows.length) return false;
    this.row = this.rows[this.index];
    this.index += 1;
    return true;
  }

  getAsObject(): Record<string, unknown> {
    return this.row ?? {};
  }

  free(): void {
    this.stmt = null;
    this.rows = null;
    this.row = null;
  }
}

export class SqlJsCompat {
  readonly raw: Database.Database;

  // 注意：这里不能写成 `constructor(readonly raw: ...)`——参数属性需要 tsc 生成赋值代码，
  // 而 `node --experimental-strip-types` 只做类型擦除，会在测试里报
  // "TypeScript parameter property is not supported in strip-only mode"。
  constructor(raw: Database.Database) {
    this.raw = raw;
  }

  /** 无参数时走 exec（支持多语句）；有参数时走 prepare（更安全且能带绑定值） */
  run(sql: string, params: unknown[] = []): void {
    if (!params.length) {
      this.raw.exec(sql);
      return;
    }
    this.raw.prepare(sql).run(...(normalize(params) as never[]));
  }

  /** 返回受影响行数：验证码「选中 + 消费」的原子 UPDATE 需要它判断成功与否 */
  runChanges(sql: string, params: unknown[] = []): number {
    return this.raw.prepare(sql).run(...(normalize(params) as never[])).changes;
  }

  /**
   * sql.js 的 `exec` 返回 `[{ columns, values }]`（多语句时每句一项）。
   * 这里只对「单条返回行的语句」给出完整结果，其余执行后返回空数组——
   * 现有调用点里 `exec` 全部用于 `SELECT ...` 取单行（countRows / last_insert_rowid / 版本号）。
   */
  exec(sql: string): SqlJsResult[] {
    const stmt = this.raw.prepare(sql);
    if (!stmt.reader) {
      stmt.run();
      return [];
    }
    const columns = stmt.columns().map((c) => c.name);
    const rows = stmt.all() as Record<string, unknown>[];
    return [{ columns, values: rows.map((r) => columns.map((c) => r[c])) }];
  }

  prepare(sql: string): CompatStatement {
    return new CompatStatement(this.raw, sql);
  }

  /**
   * sql.js 允许函数接收任意个参数；better-sqlite3 默认按 `fn.length` 推导 arity，
   * 而我们的回调是 `(...args)`（length 为 0），必须显式 `varargs` 才不会被当成零参函数。
   */
  create_function(name: string, fn: (...args: unknown[]) => unknown): void {
    this.raw.function(name, { varargs: true }, (...args: unknown[]) => fn(...args));
  }

  /** 把 WAL 合并回主库文件并截断 WAL（替代 sql.js 的整库 export） */
  checkpoint(): void {
    this.raw.pragma("wal_checkpoint(TRUNCATE)");
  }

  close(): void {
    this.raw.close();
  }
}

export function openDatabase(filePath: string): SqlJsCompat {
  const raw = new Database(filePath);
  // CON-03 显式契约：写锁冲突时等待最多 5000ms 再抛 SQLITE_BUSY。
  // better-sqlite3 默认也是 5000ms，但这里显式声明，避免依赖库默认值变化（语义不变）。
  raw.pragma("busy_timeout = 5000");
  // WAL：写入只追加 WAL 文件，不再整库重写；NORMAL 在崩溃安全与写性能之间取平衡
  raw.pragma("journal_mode = WAL");
  raw.pragma("synchronous = NORMAL");
  // 写入不等待磁盘 flush 到主库，checkpoint 时统一合并
  raw.pragma("wal_autocheckpoint = 1000");
  return new SqlJsCompat(raw);
}
