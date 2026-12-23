import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { createDirectory } from '../code-directory.js';
import { createTables, type Sql } from '../device-store.js';

/** Opens the relay's database file, making it if needed. */
export function openDatabase(file: string): { sql: Sql; close(): void } {
  // Another program, such as a backup, may hold the file for a moment. Waiting blocks every device.
  const database = new DatabaseSync(file, { timeout: 250 });
  database.exec('PRAGMA journal_mode = WAL');
  // The relay's queries are a small fixed set, so each is prepared once and kept.
  const statements = new Map<string, StatementSync>();
  const sql: Sql = (query, ...params) => {
    const statement = statements.get(query) ?? database.prepare(query);
    statements.set(query, statement);
    return statement.all(...params);
  };
  createTables(sql);
  createDirectory(sql);
  return { sql, close: () => database.close() };
}
