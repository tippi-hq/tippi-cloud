import { DurableObject } from 'cloudflare:workers';
import { INVITE_TTL_MS } from '@tippi/relay-protocol';
import { type Directory, publishCode, releaseCode, takeCode } from './code-directory.js';
import type { Sql } from './device-store.js';

/** One published code on Cloudflare, named by its ID. It deletes itself after five minutes. */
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

  async release(invite: string, device: string): Promise<void> {
    releaseCode(this.#sql, invite, device);
  }

  override async alarm(): Promise<void> {
    await this.ctx.storage.deleteAll();
  }
}

/** Finds each code's own object. */
export function directoryOf(codes: DurableObjectNamespace<CodeObject>): Directory {
  return {
    // A call can fail, for example during a deploy. The device then makes another code, and whoever
    // typed one is told it doesn't work.
    publish: (invite, device) =>
      codes
        .getByName(invite)
        .publish(invite, device)
        .catch(() => false),
    take: (invite) =>
      codes
        .getByName(invite)
        .take(invite)
        .catch(() => undefined),
    release: (invite, device) =>
      codes
        .getByName(invite)
        .release(invite, device)
        // It frees itself after five minutes anyway.
        .catch(() => undefined),
  };
}
