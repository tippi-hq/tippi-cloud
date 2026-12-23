import { DurableObject } from 'cloudflare:workers';
import { INVITE_TTL_MS } from '@tippi/relay-protocol';
import { type Directory, publishCode, takeCode } from './code-directory.js';
import type { Sql } from './device-store.js';

/** One published code on Cloudflare, named by its ID. It deletes itself once it can't be used. */
export class CodeObject extends DurableObject {
  readonly #sql: Sql = (query, ...params) => this.ctx.storage.sql.exec(query, ...params).toArray();

  async publish(invite: string, device: string): Promise<boolean> {
    const published = publishCode(this.#sql, invite, device, Date.now());
    if (published) await this.ctx.storage.setAlarm(Date.now() + INVITE_TTL_MS);
    return published;
  }

  async take(invite: string): Promise<string | undefined> {
    return takeCode(this.#sql, invite, Date.now());
  }

  override async alarm(): Promise<void> {
    await this.ctx.storage.deleteAll();
  }
}

/** Finds each code's own object. */
export function directoryOf(codes: DurableObjectNamespace<CodeObject>): Directory {
  return {
    publish: (invite, device) => codes.getByName(invite).publish(invite, device),
    take: (invite) => codes.getByName(invite).take(invite),
  };
}
