import { INVITE_TTL_MS, MAX_OPEN_INVITES, MAX_PEERS } from '@tippi/relay-protocol';

type SqlValue = string | number | null;

/** Runs one SQL statement on an SQLite database and returns its rows. */
export type Sql = (query: string, ...params: SqlValue[]) => Record<string, unknown>[];

/** Makes the tables, if the database doesn't have them yet. */
export function createTables(sql: Sql): void {
  sql(`CREATE TABLE IF NOT EXISTS peers (
    device TEXT NOT NULL, id TEXT NOT NULL, expires_at INTEGER, PRIMARY KEY (device, id)
  ) WITHOUT ROWID`);
  sql(`CREATE TABLE IF NOT EXISTS invites (
    device TEXT NOT NULL, id TEXT NOT NULL, expires_at INTEGER NOT NULL, PRIMARY KEY (device, id)
  ) WITHOUT ROWID`);
}

/** Deletes every device's expired codes and unfinished pairings. */
export function deleteExpired(sql: Sql, now: number): void {
  sql(`DELETE FROM peers WHERE expires_at <= ?`, now);
  sql(`DELETE FROM invites WHERE expires_at <= ?`, now);
  sql(`DELETE FROM published WHERE expires_at <= ?`, now);
}

/**
 * What the relay remembers about one device: who it is paired with, and its open pairing codes.
 * A peer with an expiry has joined with a code but hasn't finished the encrypted pairing yet.
 */
export class DeviceStore {
  /** Tables are made on the first write, so connecting with a made-up ID stores nothing. */
  #hasTables: boolean;

  constructor(
    private readonly device: string,
    private readonly sql: Sql,
  ) {
    this.#hasTables = sql(`SELECT 1 FROM sqlite_master WHERE name = 'invites'`).length > 0;
  }

  hasPeer(id: string, now: number): boolean {
    if (!this.#hasTables) return false;
    this.#dropExpired(now);
    return this.sql(`SELECT 1 FROM peers WHERE device = ? AND id = ?`, this.device, id).length > 0;
  }

  hasRoomFor(id: string, now: number): boolean {
    return this.hasPeer(id, now) || this.hasRoom(now);
  }

  /** Whether this device can have one more peer. */
  hasRoom(now: number): boolean {
    if (!this.#hasTables) return true;
    this.#dropExpired(now);
    return this.sql(`SELECT id FROM peers WHERE device = ?`, this.device).length < MAX_PEERS;
  }

  /** Adds a peer that still has to finish pairing. A peer that already did stays paired. */
  addPendingPeer(id: string, now: number): 'ok' | 'too_many_peers' {
    if (!this.hasRoomFor(id, now)) return 'too_many_peers';
    this.#makeTables();
    this.sql(
      `INSERT OR IGNORE INTO peers (device, id, expires_at) VALUES (?, ?, ?)`,
      this.device,
      id,
      now + INVITE_TTL_MS,
    );
    return 'ok';
  }

  confirmPeer(id: string, now: number): boolean {
    if (!this.hasPeer(id, now)) return false;
    this.sql(`UPDATE peers SET expires_at = NULL WHERE device = ? AND id = ?`, this.device, id);
    return true;
  }

  removePeer(id: string): void {
    if (!this.#hasTables) return;
    this.sql(`DELETE FROM peers WHERE device = ? AND id = ?`, this.device, id);
  }

  openInvite(id: string, now: number): 'ok' | 'too_many_invites' | 'invite_taken' {
    this.#makeTables();
    this.#dropExpired(now);
    const open = this.sql(`SELECT id FROM invites WHERE device = ?`, this.device);
    if (open.length >= MAX_OPEN_INVITES) return 'too_many_invites';
    const added = this.sql(
      `INSERT OR IGNORE INTO invites (device, id, expires_at) VALUES (?, ?, ?) RETURNING id`,
      this.device,
      id,
      now + INVITE_TTL_MS,
    );
    return added.length > 0 ? 'ok' : 'invite_taken';
  }

  hasInvite(id: string, now: number): boolean {
    if (!this.#hasTables) return false;
    this.#dropExpired(now);
    return (
      this.sql(`SELECT 1 FROM invites WHERE device = ? AND id = ?`, this.device, id).length > 0
    );
  }

  /** Uses up a pairing code. Returns false if it is unknown, expired or already used. */
  takeInvite(id: string, now: number): boolean {
    if (!this.#hasTables) return false;
    this.#dropExpired(now);
    const taken = this.sql(
      `DELETE FROM invites WHERE device = ? AND id = ? RETURNING id`,
      this.device,
      id,
    );
    return taken.length > 0;
  }

  /** Ends all of this device's codes, and returns them. */
  closeInvites(): string[] {
    if (!this.#hasTables) return [];
    const closed = this.sql(`DELETE FROM invites WHERE device = ? RETURNING id`, this.device);
    return closed.map((row) => String(row.id));
  }

  #dropExpired(now: number): void {
    this.sql(`DELETE FROM peers WHERE device = ? AND expires_at <= ?`, this.device, now);
    this.sql(`DELETE FROM invites WHERE device = ? AND expires_at <= ?`, this.device, now);
  }

  #makeTables(): void {
    if (this.#hasTables) return;
    createTables(this.sql);
    this.#hasTables = true;
  }
}
