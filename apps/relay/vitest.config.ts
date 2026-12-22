import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    projects: [
      {
        plugins: [cloudflareTest({ wrangler: { configPath: './wrangler.jsonc' } })],
        test: { name: 'cloudflare', include: ['test/*.test.ts'] },
      },
      { test: { name: 'node', include: ['test/node/*.test.ts'] } },
    ],
  },
});
