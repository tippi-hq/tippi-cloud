import { INVITE_TTL_MS } from '@tippi/relay-protocol';
import type { Sql } from './device-store.js';

/** Where devices publish codes, so that someone who only has the code can find the device. */
export interface Directory {
  /** Returns false if the code is already in use. */
  publish(invite: string, device: string): Promise<boolean>;
  /** Uses up a code. Returns the device that published it. */
  take(invite: string): Promise<string | undefined>;
  /** Frees a code, if this device published it. */
  release(invite: string, device: string): Promise<void>;
}

/** Makes the directory's table, if the database doesn't have it yet. */
export function createDirectory(sql: Sql): void {
  sql(`CREATE TABLE IF NOT EXISTS published (
    id TEXT PRIMARY KEY, device TEXT NOT NULL, expires_at INTEGER NOT NULL
  ) WITHOUT ROWID`);
}

/** Records who published a code. Returns false if it is already in use. */
export function publishCode(sql: Sql, invite: string, device: string, now: number): boolean {
  createDirectory(sql);
  sql(`DELETE FROM published WHERE id = ? AND expires_at <= ?`, invite, now);
  const added = sql(
    `INSERT OR IGNORE INTO published (id, device, expires_at) VALUES (?, ?, ?) RETURNING id`,
    invite,
    device,
    now + INVITE_TTL_MS,
  );
  return added.length > 0;
}

/** Uses up a code. Returns the device that published it, unless it is unknown or expired. */
export function takeCode(sql: Sql, invite: string, now: number): string | undefined {
  // A lookup makes no table, so trying codes that nobody published stores nothing.
  if (sql(`SELECT 1 FROM sqlite_master WHERE name = 'published'`).length === 0) return undefined;
  const [row] = sql(`DELETE FROM published WHERE id = ? RETURNING device, expires_at`, invite);
  if (!row || Number(row.expires_at) <= now) return undefined;
  return String(row.device);
}

/** Frees a code, if this device published it. Another one may have taken it since. */
export function releaseCode(sql: Sql, invite: string, device: string): void {
  if (sql(`SELECT 1 FROM sqlite_master WHERE name = 'published'`).length === 0) return;
  sql(`DELETE FROM published WHERE id = ? AND device = ?`, invite, device);
}
