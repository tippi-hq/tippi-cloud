import { INVITE_TTL_MS, MAX_OPEN_INVITES, MAX_PEERS } from '@tippi/relay-protocol';

type SqlValue = string | number | null;

/** Runs one SQL statement on the device's own SQLite database and returns its rows. */
export type Sql = (query: string, ...params: SqlValue[]) => Record<string, unknown>[];

/**
 * What the relay remembers about one device: who it is paired with, and its open pairing codes.
 * A peer with an expiry has joined with a code but hasn't finished the encrypted pairing yet.
 */
export class DeviceStore {
  readonly #sql: Sql;
  /** Tables are made on the first write, so connecting with a made-up ID stores nothing. */
  #hasTables: boolean;

  constructor(sql: Sql) {
    this.#sql = sql;
    this.#hasTables = sql(`SELECT 1 FROM sqlite_master WHERE name = 'invites'`).length > 0;
  }

  hasPeer(id: string, now: number): boolean {
    if (!this.#hasTables) return false;
    this.#dropExpired(now);
    return this.#sql(`SELECT 1 FROM peers WHERE id = ?`, id).length > 0;
  }

  hasRoomFor(id: string, now: number): boolean {
    if (!this.#hasTables || this.hasPeer(id, now)) return true;
    return this.#sql(`SELECT id FROM peers`).length < MAX_PEERS;
  }

  /** Adds a peer that still has to finish pairing. A peer that already did stays paired. */
  addPendingPeer(id: string, now: number): 'ok' | 'too_many_peers' {
    if (!this.hasRoomFor(id, now)) return 'too_many_peers';
    this.#makeTables();
    this.#sql(
      `INSERT OR IGNORE INTO peers (id, expires_at) VALUES (?, ?)`,
      id,
      now + INVITE_TTL_MS,
    );
    return 'ok';
  }

  confirmPeer(id: string, now: number): boolean {
    if (!this.hasPeer(id, now)) return false;
    this.#sql(`UPDATE peers SET expires_at = NULL WHERE id = ?`, id);
    return true;
  }

  removePeer(id: string): void {
    if (this.#hasTables) this.#sql(`DELETE FROM peers WHERE id = ?`, id);
  }

  openInvite(id: string, now: number): 'ok' | 'too_many_invites' {
    this.#makeTables();
    this.#dropExpired(now);
    if (this.#sql(`SELECT id FROM invites`).length >= MAX_OPEN_INVITES) return 'too_many_invites';
    this.#sql(
      `INSERT OR IGNORE INTO invites (id, expires_at) VALUES (?, ?)`,
      id,
      now + INVITE_TTL_MS,
    );
    return 'ok';
  }

  /** Uses up a pairing code. Returns false if it is unknown, expired or already used. */
  takeInvite(id: string, now: number): boolean {
    if (!this.#hasTables) return false;
    this.#dropExpired(now);
    return this.#sql(`DELETE FROM invites WHERE id = ? RETURNING id`, id).length > 0;
  }

  closeInvites(): void {
    if (this.#hasTables) this.#sql(`DELETE FROM invites`);
  }

  #makeTables(): void {
    if (this.#hasTables) return;
    this.#sql(`CREATE TABLE peers (id TEXT PRIMARY KEY, expires_at INTEGER)`);
    this.#sql(`CREATE TABLE invites (id TEXT PRIMARY KEY, expires_at INTEGER NOT NULL)`);
    this.#hasTables = true;
  }

  #dropExpired(now: number): void {
    this.#sql(`DELETE FROM peers WHERE expires_at <= ?`, now);
    this.#sql(`DELETE FROM invites WHERE expires_at <= ?`, now);
  }
}
