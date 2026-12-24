import { DurableObject } from 'cloudflare:workers';
import type { PushSecrets } from './env.js';
import { signInToken } from './sign-in-token.js';

/** Apple refuses a token over an hour old, and one that changes more often than every 20 minutes. */
const TOKEN_LASTS_MS = 40 * 60_000;

export interface SignIn {
  token: string;
  keyId: string;
  at: number;
}

export const isFresh = (signIn: SignIn, keyId: string, now: number) =>
  signIn.keyId === keyId && now - signIn.at < TOKEN_LASTS_MS;

/**
 * Keeps the one token that every copy of the relay signs in to Apple with. Were each to make its own, Apple
 * would refuse them for changing it too often.
 */
export class AppleSignIn extends DurableObject<PushSecrets> {
  async get(key: string, keyId: string, teamId: string): Promise<SignIn> {
    // Two at once would otherwise both make one.
    return this.ctx.blockConcurrencyWhile(async () => {
      const now = Date.now();
      const kept = this.ctx.storage.kv.get<SignIn>('signIn');
      if (kept && isFresh(kept, keyId, now)) return kept;
      const claims = { iss: teamId, iat: Math.floor(now / 1000) };
      const token = await signInToken(key, { alg: 'ES256', kid: keyId }, claims);
      const signIn = { token, keyId, at: now };
      this.ctx.storage.kv.put('signIn', signIn);
      return signIn;
    });
  }
}
