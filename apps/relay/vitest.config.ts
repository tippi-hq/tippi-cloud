import { generateKeyPairSync } from 'node:crypto';
import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

const pkcs8 = { type: 'pkcs8', format: 'pem' } as const;
/** Made for each run, so that no key is ever in the repo. */
const secrets = {
  APNS_KEY: generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export(pkcs8).toString(),
  APNS_KEY_ID: 'KEY0000001',
  APPLE_TEAM_ID: '1234567890',
  GOOGLE_SERVICE_ACCOUNT: JSON.stringify({
    project_id: 'tippi-test',
    client_email: 'relay@tippi-test.example.com',
    private_key_id: 'google-key',
    private_key: generateKeyPairSync('rsa', { modulusLength: 2048 })
      .privateKey.export(pkcs8)
      .toString(),
  }),
};

export default defineConfig({
  test: {
    projects: [
      {
        plugins: [
          cloudflareTest({
            wrangler: { configPath: './wrangler.jsonc' },
            miniflare: { bindings: secrets },
          }),
        ],
        test: { name: 'cloudflare', include: ['test/*.test.ts', 'test/push/*.test.ts'] },
      },
      { test: { name: 'node', include: ['test/node/*.test.ts'] } },
    ],
  },
});
