import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { unstable_startWorker } from 'wrangler';

export interface TestRelay {
  readonly url: string;
  stop(): Promise<void>;
  /** Stops the relay and starts it again with the same data. */
  restart?(): Promise<void>;
}

const relayFolder = new URL('../../../apps/relay/', import.meta.url);

/** Runs a Worker in Cloudflare's own runtime. */
export async function startWorker(config = new URL('wrangler.jsonc', relayFolder)) {
  const worker = await unstable_startWorker({
    config: config.pathname,
    dev: { server: { port: 0 }, inspector: false, persist: false, logLevel: 'error' },
  });
  const url = (await worker.url).href.replace('http', 'ws');
  return { url, stop: () => worker.dispose() } satisfies TestRelay;
}

/** Runs the same bundle as the Docker image. */
export async function startNode(): Promise<TestRelay> {
  const folder = await mkdtemp(join(tmpdir(), 'relay-'));
  const port = await freePort();
  const url = `ws://localhost:${port}`;
  const env = { PUBLIC_URL: url, PORT: `${port}`, DATA_FILE: join(folder, 'relay.db') };
  const launch = async (): Promise<ChildProcess> => {
    const main = new URL('dist/node/main.cjs', relayFolder).pathname;
    const child = spawn(process.execPath, [main], { env, stdio: ['ignore', 'pipe', 'inherit'] });
    await once(child.stdout, 'data');
    return child;
  };
  const end = async (child: ChildProcess) => {
    const exited = once(child, 'exit');
    child.kill('SIGTERM');
    const [code] = await exited;
    if (code !== 0) throw new Error(`The relay stopped with code ${code}`);
  };
  let child = await launch();
  return {
    url,
    stop: async () => {
      await end(child);
      await rm(folder, { recursive: true });
    },
    restart: async () => {
      await end(child);
      child = await launch();
    },
  };
}

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const probe = createServer().listen(0, () => {
      const address = probe.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}
