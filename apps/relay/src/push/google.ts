import { toBase64Url } from '@tippi/relay-protocol';
import { z } from 'zod';
import { APP_ID, type PushResult, type PushSecrets } from './env.js';
import { signInToken } from './sign-in-token.js';

const ServiceAccount = z.object({
  project_id: z.string(),
  client_email: z.string(),
  private_key_id: z.string(),
  private_key: z.string(),
});
type ServiceAccount = z.infer<typeof ServiceAccount>;

const Access = z.object({ access_token: z.string(), expires_in: z.number() });
const SCOPES =
  'https://www.googleapis.com/auth/firebase.messaging https://www.googleapis.com/auth/playintegrity';
const KEEP_TRYING = '86400s';
/** A proof this old may have been taken from somewhere. */
const PROOF_LASTS_MS = 10 * 60_000;

/** Google's own reading of a proof. Only the parts that decide are read. */
const Verdict = z.object({
  tokenPayloadExternal: z.object({
    requestDetails: z.object({
      requestPackageName: z.literal(APP_ID),
      nonce: z.string(),
      timestampMillis: z.coerce.number(),
    }),
    appIntegrity: z.object({ appRecognitionVerdict: z.literal('PLAY_RECOGNIZED') }),
    deviceIntegrity: z.object({
      deviceRecognitionVerdict: z
        .array(z.string())
        .refine((all) => all.includes('MEETS_DEVICE_INTEGRITY')),
    }),
  }),
});

/** Shared by all phones that this copy of the relay wakes. */
let access: { token: string; keyId: string; until: number } | undefined;

function serviceAccount({ GOOGLE_SERVICE_ACCOUNT }: PushSecrets): ServiceAccount | undefined {
  return GOOGLE_SERVICE_ACCOUNT
    ? ServiceAccount.parse(JSON.parse(GOOGLE_SERVICE_ACCOUNT))
    : undefined;
}

async function ask(account: ServiceAccount, url: string, body: object): Promise<Response> {
  const now = Date.now();
  if (access?.keyId !== account.private_key_id || now > access.until) {
    const at = Math.floor(now / 1000);
    const assertion = await signInToken(
      account.private_key,
      { alg: 'RS256', kid: account.private_key_id },
      {
        iss: account.client_email,
        scope: SCOPES,
        aud: 'https://oauth2.googleapis.com/token',
        iat: at,
        exp: at + 3600,
      },
    );
    const response = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion,
      }),
    });
    const { access_token, expires_in } = Access.parse(await response.json());
    // A minute early, so it can't run out on the way.
    const until = now + (expires_in - 60) * 1000;
    access = { token: access_token, keyId: account.private_key_id, until };
  }
  return fetch(url, {
    method: 'POST',
    headers: { authorization: `Bearer ${access.token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

/** Wakes an Android phone. The message is empty: the app does the rest. */
export async function wakeAndroid(secrets: PushSecrets, token: string): Promise<PushResult> {
  const account = serviceAccount(secrets);
  if (!account) return 'failed';
  const url = `https://fcm.googleapis.com/v1/projects/${account.project_id}/messages:send`;
  const android = { priority: 'HIGH', ttl: KEEP_TRYING };
  const response = await ask(account, url, { message: { fid: token, android } });
  if (response.ok) return 'sent';
  return response.status === 404 ? 'gone' : 'failed';
}

/**
 * Whether Google says that this comes from our app, as Play installed it, on a real phone. Throws if Google
 * doesn't say either way.
 */
export async function isOurAndroidApp(
  secrets: PushSecrets,
  hash: Uint8Array,
  proof: string,
): Promise<boolean> {
  const account = serviceAccount(secrets);
  if (!account) throw new Error('No Google service account');
  const url = `https://playintegrity.googleapis.com/v1/${APP_ID}:decodeIntegrityToken`;
  const response = await ask(account, url, { integrity_token: proof });
  // It can't read the proof.
  if (response.status === 400) return false;
  if (!response.ok) throw new Error('Google did not check the proof');
  const { data } = Verdict.safeParse(await response.json());
  if (!data) return false;
  const { nonce, timestampMillis } = data.tokenPayloadExternal.requestDetails;
  // Google may add the padding that this spelling leaves out.
  return (
    nonce.replace(/=+$/, '') === toBase64Url(hash) &&
    Math.abs(Date.now() - timestampMillis) < PROOF_LASTS_MS
  );
}
