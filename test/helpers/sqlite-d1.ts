// Node 標準の SQLite（node:sqlite）を D1 の形で包んだもの。
// migrations/ をそのまま流すので、ルートのテストでも本番と同じSQLとスキーマが動く。
// 使っているメソッド（bind / first / all / run / batch）だけを用意している。
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

const MIGRATIONS_DIR = new URL("../../migrations/", import.meta.url);

export function createTestDb(): D1Database {
  const sqlite = new DatabaseSync(":memory:");
  for (const file of readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql")).sort()) {
    sqlite.exec(readFileSync(new URL(file, MIGRATIONS_DIR), "utf8"));
  }

  const prepare = (sql: string, binds: SQLInputValue[] = []) => ({
    bind: (...values: SQLInputValue[]) => prepare(sql, values),
    async first() {
      return sqlite.prepare(sql).get(...binds) ?? null;
    },
    async all() {
      return { results: sqlite.prepare(sql).all(...binds), success: true, meta: {} };
    },
    async run() {
      const { changes, lastInsertRowid } = sqlite.prepare(sql).run(...binds);
      return {
        results: [],
        success: true,
        meta: { changes: Number(changes), last_row_id: Number(lastInsertRowid) },
      };
    },
  });

  return {
    prepare: (sql: string) => prepare(sql),
    async batch(statements: { run(): Promise<unknown> }[]) {
      const results = [];
      for (const s of statements) results.push(await s.run());
      return results;
    },
  } as unknown as D1Database;
}
